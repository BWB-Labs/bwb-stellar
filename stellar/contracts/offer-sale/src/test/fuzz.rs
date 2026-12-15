//! Stateful fuzzing: random sequences of calls by random actors against one
//! offering, beside a plain model of what the sale should hold. The model
//! predicts each call's outcome, success or the exact error code (the
//! sale's own, the allowlist's, the pause's or an asset's), and the call
//! must return it. After every random step the contract must agree with the
//! model and with its own accounting, so a refused call is shown to change
//! nothing.
//!
//! A sequence starts with a fixed prefix that sets the sale up: nothing,
//! two large purchases taken to Closing, Successful or Failed, or a crowd
//! of one-token purchases (alice up to `MAX_PURCHASES`, bob and dave enough
//! that a refund of all three exceeds `REFUND_UNITS`). Prefix steps go
//! through `apply` like the rest, with the invariants checked after each,
//! except through the crowd, checked once at its end to keep it affordable.
//! Ten random steps follow a short prefix, up to six the crowd.
//!
//! A separate input-property test runs the constructor with random terms.
//!
//! `apply` and `check_invariants` are plain functions so another driver
//! (cargo-fuzz) could call them too.

extern crate std;

use proptest::prelude::*;
use std::{vec, vec::Vec as StdVec};

use offer_allowlist::OfferAllowlistError;
use soroban_sdk::{
    testutils::{Address as _, EnvTestConfig},
    Address, Env,
};

use super::{
    code, err, setup_in, setup_preparing_in, Setup, COOLING_OFF, MIN_PERCENT, PRICE, SUPPLY,
};
use crate::{
    Contracts, OfferSale, OfferSaleError, PowerHolders, SaleConfig, SaleState,
    MAX_COOLING_OFF_SECS, MAX_PURCHASES, MAX_REFUND, MAX_RELEASE, MIN_COOLING_OFF_SECS,
    REFUND_UNITS,
};

/// What each investor holds in payment asset at the start: the whole
/// supply's worth, so only a payment with change on top of the last tokens
/// can run past a balance.
const FUNDS: i128 = SUPPLY * PRICE;
/// alice, bob and dave are on the allowlist; carol is funded but never
/// allowed.
const INVESTORS: usize = 4;
const ALICE: usize = 0;
const BOB: usize = 1;
const CAROL: usize = 2;
const DAVE: usize = 3;

/// OpenZeppelin's pause errors.
const ENFORCED_PAUSE: u32 = 1000;
const EXPECTED_PAUSE: u32 = 1001;
/// The Stellar Asset Contract's error for a balance too low to pay.
const ASSET_BALANCE: u32 = 10;
/// The offering token's error for a balance too low to transfer.
const TOKEN_BALANCE: u32 = 100;

/// Who signs an owner- or pauser-gated call.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Actor {
    Owner,
    Platform,
    Investor(usize),
}

/// One call, or a move of the clock. Amounts given as a percentage are
/// taken of what the model says is available when the step runs, so they
/// land on both sides of the limit.
#[derive(Clone, Debug)]
enum Op {
    /// `tokens * PRICE + extra` of payment asset.
    Buy {
        investor: usize,
        tokens: i128,
        extra: i128,
    },
    CoolingOffRefund(usize),
    Close(Actor),
    Reopen(Actor),
    Cancel(Actor),
    Finalize,
    Release(StdVec<usize>),
    Refund(StdVec<usize>),
    /// One leg of `percent` of the withdrawable amount, to the treasury or
    /// to the sale itself.
    WithdrawPayment {
        caller: Actor,
        to_sale: bool,
        percent: i128,
    },
    /// `percent` of the tokens the sale holds, to the owner.
    WithdrawTokens {
        caller: Actor,
        percent: i128,
    },
    Pause(Actor),
    Unpause(Actor),
    Advance(u64),
}

/// One purchase as the model keeps it. `period` is the allowlist period it
/// was charged to, read from the allowlist when it was made.
#[derive(Clone, Debug)]
struct Bought {
    tokens: i128,
    paid: i128,
    at: u64,
    period: u32,
}

/// The sale as it should be.
#[derive(Clone, Debug)]
struct Model {
    state: SaleState,
    paused: bool,
    now: u64,
    last_purchase_at: u64,
    sold: i128,
    raised: i128,
    released: i128,
    withdrawn: i128,
    burned: i128,
    tokens_withdrawn: i128,
    /// Purchases still reserved, per investor.
    live: [StdVec<Bought>; INVESTORS],
    /// Purchases delivered by `release`: their allowlist receipts stay charged.
    delivered: [StdVec<Bought>; INVESTORS],
}

impl Model {
    fn new(now: u64) -> Self {
        Model {
            state: SaleState::Active,
            paused: false,
            now,
            last_purchase_at: 0,
            sold: 0,
            raised: 0,
            released: 0,
            withdrawn: 0,
            burned: 0,
            tokens_withdrawn: 0,
            live: Default::default(),
            delivered: Default::default(),
        }
    }

    fn meets_minimum(&self) -> bool {
        self.sold * 100 >= SUPPLY * i128::from(MIN_PERCENT)
    }

    /// What `investor` has charged to the allowlist in `period`.
    fn charged(&self, investor: usize, period: u32) -> i128 {
        self.live[investor]
            .iter()
            .chain(self.delivered[investor].iter())
            .filter(|b| b.period == period)
            .map(|b| b.paid)
            .sum()
    }

    fn spent(&self, investor: usize) -> i128 {
        self.live[investor]
            .iter()
            .chain(self.delivered[investor].iter())
            .map(|b| b.paid)
            .sum()
    }

    /// Tokens the sale contract should hold.
    fn held(&self) -> i128 {
        SUPPLY - self.burned - self.released - self.tokens_withdrawn
    }
}

/// One offering under test, with the model beside it.
struct Fuzz<'a> {
    s: Setup<'a>,
    investors: [Address; INVESTORS],
    /// Where payouts go.
    treasury: Address,
    model: Model,
}

impl Fuzz<'_> {
    fn new() -> Self {
        // One environment per case: no ledger snapshot written at drop, and
        // no diagnostic events, which nothing here reads and which double
        // the cost of every call.
        let e = Env::new_with_config(EnvTestConfig {
            capture_snapshot_at_drop: false,
        });
        e.host().set_diagnostic_level(Default::default()).unwrap();
        let s = setup_in(e);
        let carol = Address::generate(&s.e);
        s.fund(&carol, FUNDS);
        let dave = Address::generate(&s.e);
        s.allow(&dave, FUNDS);
        s.fund(&dave, FUNDS);
        let treasury = Address::generate(&s.e);
        let investors = [s.alice.clone(), s.bob.clone(), carol, dave];
        let model = Model::new(s.e.ledger().timestamp());
        Fuzz {
            s,
            investors,
            treasury,
            model,
        }
    }

    fn period(&self) -> u32 {
        self.s.allowlist.allocation(&self.investors[ALICE]).period
    }
}

impl Model {
    fn payout(&self, percent: i128) -> i128 {
        (self.raised - self.withdrawn) * percent / 100
    }

    fn token_withdrawal(&self, percent: i128) -> i128 {
        self.held() * percent / 100
    }

    /// The model after `op`, or the code of the error the contract must
    /// refuse it with. `period` is the allowlist's current period. The
    /// checks run in the contract's order, since the first that fails
    /// names the error.
    fn step(&self, op: &Op, period: u32) -> Result<Model, u32> {
        use OfferSaleError as E;
        let fail = |e: E| Err(e as u32);
        let mut next = self.clone();
        let open = matches!(self.state, SaleState::Active | SaleState::Closing);
        match op {
            Op::Buy {
                investor,
                tokens,
                extra,
            } => {
                let (i, tokens) = (*investor, *tokens);
                let amount = tokens * PRICE + extra;
                if self.paused {
                    return Err(ENFORCED_PAUSE);
                }
                if self.state != SaleState::Active {
                    return fail(E::NotActive);
                }
                if amount <= 0 {
                    return fail(E::NonPositiveAmount);
                }
                if amount / PRICE > SUPPLY - self.sold {
                    return fail(E::ExceedsSupply);
                }
                if self.live[i].len() >= MAX_PURCHASES as usize {
                    return fail(E::TooManyPurchases);
                }
                if amount > FUNDS - self.spent(i) {
                    return Err(ASSET_BALANCE);
                }
                if *extra != 0 {
                    return fail(E::NotWholeTokens);
                }
                if i == CAROL {
                    return Err(OfferAllowlistError::InvestorNotEnabled as u32);
                }
                if self.charged(i, period) + amount > FUNDS {
                    return Err(OfferAllowlistError::AllocationExceeded as u32);
                }
                next.live[i].push(Bought {
                    tokens,
                    paid: amount,
                    at: self.now,
                    period,
                });
                next.sold += tokens;
                next.raised += amount;
                next.last_purchase_at = self.now;
                if next.sold == SUPPLY {
                    next.state = SaleState::Closing;
                }
            }
            Op::CoolingOffRefund(i) => {
                let still_open = |b: &Bought| self.now <= b.at + COOLING_OFF;
                if !open {
                    return fail(E::NotOpen);
                }
                if self.live[*i].is_empty() {
                    return fail(E::NothingReserved);
                }
                if !self.live[*i].iter().any(still_open) {
                    return fail(E::CoolingOffClosed);
                }
                let (undone, kept) = self.live[*i].iter().cloned().partition(still_open);
                let undone: StdVec<Bought> = undone;
                next.live[*i] = kept;
                next.sold -= undone.iter().map(|b| b.tokens).sum::<i128>();
                next.raised -= undone.iter().map(|b| b.paid).sum::<i128>();
                if self.state == SaleState::Closing && !next.meets_minimum() {
                    next.state = SaleState::Active;
                }
            }
            Op::Close(caller) => {
                if *caller != Actor::Owner {
                    return fail(E::NotOwner);
                }
                if self.state != SaleState::Active {
                    return fail(E::NotActive);
                }
                if !self.meets_minimum() {
                    return fail(E::BelowMinimum);
                }
                next.state = SaleState::Closing;
            }
            Op::Reopen(caller) => {
                if *caller != Actor::Owner {
                    return fail(E::NotOwner);
                }
                if self.state != SaleState::Closing {
                    return fail(E::NotClosing);
                }
                if self.sold == SUPPLY {
                    return fail(E::ExceedsSupply);
                }
                next.state = SaleState::Active;
            }
            Op::Cancel(caller) => {
                if *caller != Actor::Owner {
                    return fail(E::NotOwner);
                }
                if !open {
                    return fail(E::NotOpen);
                }
                next.state = SaleState::Failed;
            }
            Op::Finalize => {
                if self.state != SaleState::Closing {
                    return fail(E::NotClosing);
                }
                if self.now <= self.last_purchase_at + COOLING_OFF {
                    return fail(E::CoolingOffOpen);
                }
                if !self.meets_minimum() {
                    return fail(E::BelowMinimum);
                }
                if self.held() < self.sold {
                    return fail(E::TokensMissing);
                }
                next.burned += self.held() - self.sold;
                next.state = SaleState::Successful;
            }
            Op::Release(list) => {
                if self.paused {
                    return Err(ENFORCED_PAUSE);
                }
                if self.state != SaleState::Successful {
                    return fail(E::NotSuccessful);
                }
                if list.len() > MAX_RELEASE as usize {
                    return fail(E::BatchTooLarge);
                }
                for &i in list {
                    let live = core::mem::take(&mut next.live[i]);
                    next.released += live.iter().map(|b| b.tokens).sum::<i128>();
                    next.delivered[i].extend(live);
                }
            }
            Op::Refund(list) => {
                if self.state != SaleState::Failed {
                    return fail(E::NotFailed);
                }
                if list.len() > MAX_REFUND as usize {
                    return fail(E::BatchTooLarge);
                }
                let mut seen = StdVec::new();
                let mut units = 0;
                for &i in list {
                    if !seen.contains(&i) {
                        seen.push(i);
                        if !self.live[i].is_empty() {
                            units += 2 + self.live[i].len();
                        }
                    }
                }
                if units > REFUND_UNITS as usize {
                    return fail(E::BatchTooLarge);
                }
                for i in seen {
                    let live = core::mem::take(&mut next.live[i]);
                    next.sold -= live.iter().map(|b| b.tokens).sum::<i128>();
                    next.raised -= live.iter().map(|b| b.paid).sum::<i128>();
                }
            }
            Op::WithdrawPayment {
                caller,
                to_sale,
                percent,
            } => {
                let amount = self.payout(*percent);
                if self.paused {
                    return Err(ENFORCED_PAUSE);
                }
                if *caller != Actor::Owner {
                    return fail(E::NotOwner);
                }
                if self.state != SaleState::Successful {
                    return fail(E::NotSuccessful);
                }
                if amount <= 0 {
                    return fail(E::NonPositiveAmount);
                }
                if *to_sale {
                    return fail(E::InvalidRecipient);
                }
                if amount > self.raised - self.withdrawn {
                    return fail(E::ExceedsWithdrawable);
                }
                next.withdrawn += amount;
            }
            Op::WithdrawTokens { caller, percent } => {
                let amount = self.token_withdrawal(*percent);
                if self.paused {
                    return Err(ENFORCED_PAUSE);
                }
                if *caller != Actor::Owner {
                    return fail(E::NotOwner);
                }
                if self.state != SaleState::Failed {
                    return fail(E::NotFailed);
                }
                if amount <= 0 {
                    return fail(E::NonPositiveAmount);
                }
                if amount > self.held() {
                    return Err(TOKEN_BALANCE);
                }
                next.tokens_withdrawn += amount;
            }
            Op::Pause(caller) => {
                if matches!(caller, Actor::Investor(_)) {
                    return fail(E::NotPauser);
                }
                if self.paused {
                    return Err(ENFORCED_PAUSE);
                }
                next.paused = true;
            }
            Op::Unpause(caller) => {
                if *caller != Actor::Owner {
                    return fail(E::NotOwner);
                }
                if !self.paused {
                    return Err(EXPECTED_PAUSE);
                }
                next.paused = false;
            }
            Op::Advance(secs) => next.now += secs,
        }
        Ok(next)
    }
}

impl Fuzz<'_> {
    fn address(&self, actor: Actor) -> Address {
        match actor {
            Actor::Owner => self.s.owner.clone(),
            Actor::Platform => self.s.platform.clone(),
            Actor::Investor(i) => self.investors[i].clone(),
        }
    }

    fn list(&self, list: &[usize]) -> soroban_sdk::Vec<Address> {
        let mut v = soroban_sdk::Vec::new(&self.s.e);
        for &i in list {
            v.push_back(self.investors[i].clone());
        }
        v
    }

    /// Makes the call `op` names and returns its outcome. Amounts come
    /// from the model as it stands before the step.
    fn call(&self, op: &Op) -> Result<(), soroban_sdk::Error> {
        let c = &self.s.client;
        let m = &self.model;
        macro_rules! passed {
            ($r:expr) => {
                match $r {
                    Ok(Ok(_)) => Ok(()),
                    failed => Err(err(failed)),
                }
            };
        }
        match op {
            Op::Buy {
                investor,
                tokens,
                extra,
            } => passed!(c.try_buy(&self.investors[*investor], &(tokens * PRICE + extra))),
            Op::CoolingOffRefund(i) => passed!(c.try_cooling_off_refund(&self.investors[*i])),
            Op::Close(a) => passed!(c.try_close(&self.address(*a))),
            Op::Reopen(a) => passed!(c.try_reopen(&self.address(*a))),
            Op::Cancel(a) => passed!(c.try_cancel(&self.address(*a))),
            Op::Finalize => passed!(c.try_finalize()),
            Op::Release(list) => passed!(c.try_release(&self.list(list))),
            Op::Refund(list) => passed!(c.try_refund(&self.list(list))),
            Op::WithdrawPayment {
                caller,
                to_sale,
                percent,
            } => {
                let to = if *to_sale {
                    self.s.id.clone()
                } else {
                    self.treasury.clone()
                };
                let payouts = self.s.payouts(&[(&to, m.payout(*percent))]);
                passed!(c.try_withdraw_payment(&payouts, &self.address(*caller)))
            }
            Op::WithdrawTokens { caller, percent } => {
                let amount = m.token_withdrawal(*percent);
                passed!(c.try_withdraw_tokens(&self.s.owner, &amount, &self.address(*caller)))
            }
            Op::Pause(a) => passed!(c.try_pause(&self.address(*a))),
            Op::Unpause(a) => passed!(c.try_unpause(&self.address(*a))),
            Op::Advance(secs) => {
                self.s.advance(*secs);
                Ok(())
            }
        }
    }
}

/// Runs `op` on the contract and checks the outcome is the one the model
/// predicts: success, or the exact error. A pass moves the model on; a
/// refusal leaves it as it was, so the next `check_invariants` proves the
/// refused call changed nothing.
fn apply(f: &mut Fuzz, op: &Op) {
    // Only a purchase reads the period; skipping the call elsewhere saves
    // time for more steps.
    let period = if matches!(op, Op::Buy { .. }) {
        f.period()
    } else {
        0
    };
    let next = f.model.step(op, period);
    let outcome = f.call(op);
    assert_eq!(
        outcome,
        next.as_ref().map(|_| ()).map_err(|n| code(*n)),
        "{op:?} on {:?}",
        f.model
    );
    if let Ok(m) = next {
        assert!(
            allowed(f.model.state, m.state),
            "{op:?} moved {:?} to {:?}",
            f.model.state,
            m.state
        );
        f.model = m;
    }
}

/// The lifecycle's edges once activated. The model's state is checked
/// against the contract after every step, so this holds for both.
fn allowed(from: SaleState, to: SaleState) -> bool {
    use SaleState::*;
    from == to
        || matches!(
            (from, to),
            (Active, Closing)
                | (Closing, Active)
                | (Closing, Successful)
                | (Active | Closing, Failed)
        )
}

/// The contract agrees with the model, and with itself.
fn check_invariants(f: &Fuzz) {
    let s = &f.s;
    let m = &f.model;
    let a = s.client.accounting();

    // The model's view.
    assert_eq!(s.client.state(), m.state);
    assert_eq!(s.client.paused(), m.paused);
    assert_eq!(a.supply, SUPPLY);
    assert_eq!(a.sold_tokens, m.sold);
    assert_eq!(a.raised, m.raised);
    assert_eq!(a.released_tokens, m.released);
    assert_eq!(a.withdrawn, m.withdrawn);

    // The accounting on its own: every sold token was paid in full, nothing
    // is sold twice, and the sale holds exactly the money it still owes.
    assert_eq!(a.raised, a.sold_tokens * PRICE);
    assert!(0 <= a.released_tokens && a.released_tokens <= a.sold_tokens);
    assert!(a.sold_tokens <= a.supply);
    assert!(0 <= a.withdrawn && a.withdrawn <= a.raised);
    assert_eq!(s.usdc.balance(&s.id), a.raised - a.withdrawn);

    // Tokens: sold + left = supply until the decision; then the unsold are
    // burned on success, or go back to the owner on failure.
    let held = s.token.balance(&s.id);
    assert_eq!(held, m.held());
    assert_eq!(s.token.total_supply(), SUPPLY - m.burned);
    match m.state {
        SaleState::Active | SaleState::Closing => assert_eq!(held, SUPPLY),
        SaleState::Successful => assert_eq!(held, a.sold_tokens - a.released_tokens),
        SaleState::Failed => assert_eq!(held, SUPPLY - m.tokens_withdrawn),
        SaleState::Preparing => unreachable!("the fuzz starts activated"),
    }
    if m.state == SaleState::Closing {
        assert!(m.meets_minimum(), "Closing below the minimum");
    }

    // Reservations: each is the sum of its purchases, together with what
    // was released they make up what was sold.
    // alice's allocation names the period; read once, it serves both.
    let alice = s.allowlist.allocation(&f.investors[ALICE]);
    let period = alice.period;
    let mut reserved = 0;
    for (i, who) in f.investors.iter().enumerate() {
        // Money per investor: what they paid for and still hold a claim on,
        // or received tokens for. carol is never allowed, so her balance is
        // all there is to watch.
        assert_eq!(s.usdc.balance(who), FUNDS - m.spent(i));
        if i == CAROL {
            continue;
        }
        let live = &m.live[i];
        match s.client.reservation(who) {
            None => assert!(live.is_empty(), "investor {i} lost a reservation"),
            Some(r) => {
                let purchases: StdVec<_> = r.purchases.values().iter().collect();
                assert_eq!(r.tokens, purchases.iter().map(|p| p.tokens).sum::<i128>());
                assert_eq!(r.paid, purchases.iter().map(|p| p.paid).sum::<i128>());
                assert_eq!(r.paid, r.tokens * PRICE);
                assert!(r.purchases.len() <= MAX_PURCHASES);
                let mut got: StdVec<_> =
                    purchases.iter().map(|p| (p.at, p.tokens, p.paid)).collect();
                let mut want: StdVec<_> = live.iter().map(|b| (b.at, b.tokens, b.paid)).collect();
                got.sort();
                want.sort();
                assert_eq!(got, want, "investor {i}'s purchases");
                reserved += r.tokens;
            }
        }
        let delivered: i128 = m.delivered[i].iter().map(|b| b.tokens).sum();
        assert_eq!(s.token.balance(who), delivered);
        // The allowlist is charged for exactly the purchases not undone.
        let consumed = if i == ALICE {
            alice.consumed
        } else {
            s.allowlist.allocation(who).consumed
        };
        assert_eq!(consumed, m.charged(i, period));
    }
    assert_eq!(reserved + a.released_tokens, a.sold_tokens);
    // Payouts reach the treasury, token withdrawals the owner.
    assert_eq!(s.usdc.balance(&f.treasury), a.withdrawn);
    assert_eq!(s.token.balance(&s.owner), m.tokens_withdrawn);

    let finalizable_at = if m.last_purchase_at == 0 {
        0
    } else {
        m.last_purchase_at + COOLING_OFF + 1
    };
    assert_eq!(s.client.finalizable_at(), finalizable_at);
    let withdrawable = if m.state == SaleState::Successful {
        a.raised - a.withdrawn
    } else {
        0
    };
    assert_eq!(s.client.withdrawable(), withdrawable);
}

fn investor() -> impl Strategy<Value = usize> {
    0..INVESTORS
}

/// Mostly the owner, so the owner's calls get through often enough to
/// move the sale along.
fn actor() -> impl Strategy<Value = Actor> {
    prop_oneof![
        4 => Just(Actor::Owner),
        1 => Just(Actor::Platform),
        1 => investor().prop_map(Actor::Investor),
    ]
}

fn investors(batch: usize) -> impl Strategy<Value = StdVec<usize>> {
    prop_oneof![
        9 => prop::collection::vec(investor(), 0..=4),
        1 => prop::collection::vec(investor(), batch..=batch + 2),
    ]
}

fn percent() -> impl Strategy<Value = i128> {
    prop_oneof![Just(0i128), Just(100), 1i128..=100, 101i128..=150]
}

fn op() -> impl Strategy<Value = Op> {
    let buy = (
        investor(),
        prop_oneof![
            4 => 1i128..=100,
            3 => 100i128..=400,
            1 => 0i128..=SUPPLY + 10,
        ],
        prop_oneof![9 => Just(0i128), 1 => 1i128..PRICE],
    )
        .prop_map(|(investor, tokens, extra)| Op::Buy {
            investor,
            tokens,
            extra,
        });
    let advance = prop_oneof![
        1u64..=3_600,
        Just(86_400),
        Just(COOLING_OFF),
        Just(COOLING_OFF + 1),
        1u64..=40 * 86_400,
    ]
    .prop_map(Op::Advance);
    let withdraw_payment =
        (actor(), prop::bool::weighted(0.1), percent()).prop_map(|(caller, to_sale, percent)| {
            Op::WithdrawPayment {
                caller,
                to_sale,
                percent,
            }
        });
    let withdraw_tokens =
        (actor(), percent()).prop_map(|(caller, percent)| Op::WithdrawTokens { caller, percent });
    prop_oneof![
        6 => buy,
        4 => advance,
        2 => investor().prop_map(Op::CoolingOffRefund),
        2 => actor().prop_map(Op::Close),
        1 => actor().prop_map(Op::Reopen),
        1 => actor().prop_map(Op::Cancel),
        2 => Just(Op::Finalize),
        4 => investors(MAX_RELEASE as usize).prop_map(Op::Release),
        4 => investors(MAX_REFUND as usize).prop_map(Op::Refund),
        4 => withdraw_payment,
        4 => withdraw_tokens,
        1 => actor().prop_map(Op::Pause),
        1 => actor().prop_map(Op::Unpause),
    ]
}

/// `count` one-token purchases by `investor`.
fn one_token_buys(investor: usize, count: u32) -> impl Iterator<Item = Op> {
    (0..count).map(move |_| Op::Buy {
        investor,
        tokens: 1,
        extra: 0,
    })
}

/// A start for the random tail. Mostly alice and bob holding at least the
/// minimum with the sale left Active, Closing, Successful or Failed;
/// sometimes nothing; rarely, as it costs 43 purchases, the crowd: alice
/// at `MAX_PURCHASES`, bob at 12 and dave at 11, so refunding all three
/// costs 22 + 14 + 13 = 49 units, one more than `REFUND_UNITS`. The crowd
/// then tries alice's 21st purchase, or is cancelled and refunded in one
/// call; both must be refused.
fn prefix() -> impl Strategy<Value = StdVec<Op>> {
    let buys = (400i128..=500, 350i128..=500).prop_map(|(a, b)| {
        vec![
            Op::Buy {
                investor: ALICE,
                tokens: a,
                extra: 0,
            },
            Op::Buy {
                investor: BOB,
                tokens: b,
                extra: 0,
            },
        ]
    });
    // Weighted toward the decided states, where release, payouts, refunds
    // and token withdrawals run.
    let then = prop_oneof![
        2 => Just(vec![]),
        2 => Just(vec![Op::Close(Actor::Owner)]),
        3 => Just(vec![
            Op::Close(Actor::Owner),
            Op::Advance(COOLING_OFF + 1),
            Op::Finalize,
        ]),
        3 => Just(vec![Op::Cancel(Actor::Owner)]),
    ];
    let crowd = || {
        one_token_buys(ALICE, MAX_PURCHASES)
            .chain(one_token_buys(BOB, 12))
            .chain(one_token_buys(DAVE, 11))
            .collect::<StdVec<_>>()
    };
    let crowd_then = prop_oneof![
        Just(vec![Op::Buy {
            investor: ALICE,
            tokens: 1,
            extra: 0,
        }]),
        Just(vec![
            Op::Cancel(Actor::Owner),
            Op::Refund(vec![ALICE, BOB, DAVE]),
        ]),
    ];
    prop_oneof![
        6 => Just(vec![]),
        23 => (buys, then).prop_map(|(mut ops, then)| {
            ops.extend(then);
            ops
        }),
        1 => crowd_then.prop_map(move |then| {
            let mut ops = crowd();
            ops.extend(then);
            ops
        }),
    ]
}

/// A prefix longer than this is the crowd.
const SHORT_PREFIX: usize = 5;

/// Random steps after a short prefix: as many as fit the test's time budget
/// (about 20 s in debug at 256 cases) with the invariants checked after
/// each, so the decided states see release, payouts, refunds and token
/// withdrawals in a row.
const TAIL: usize = 10;

/// A prefix and the random steps after it: `TAIL` after a short prefix, up
/// to 6 after the costly crowd.
fn sequence() -> impl Strategy<Value = (StdVec<Op>, StdVec<Op>)> {
    prefix().prop_flat_map(|prefix| {
        let len = if prefix.len() > SHORT_PREFIX {
            1..=6
        } else {
            TAIL..=TAIL
        };
        (Just(prefix), prop::collection::vec(op(), len))
    })
}

/// Builds an offering and runs `prefix` then `tail` on it. The invariants
/// are checked after every step, but through the crowd's 43 purchases only
/// once, at its end, to keep it affordable.
fn run(prefix: &[Op], tail: &[Op]) {
    let mut f = Fuzz::new();
    check_invariants(&f);
    let each_step = prefix.len() <= SHORT_PREFIX;
    for op in prefix {
        apply(&mut f, op);
        if each_step {
            check_invariants(&f);
        }
    }
    if !each_step {
        check_invariants(&f);
    }
    for op in tail {
        apply(&mut f, op);
        check_invariants(&f);
    }
}

/// The constructor accepts `config` exactly when the price is positive, the
/// cooling-off is within `MIN_COOLING_OFF_SECS..=MAX_COOLING_OFF_SECS` and
/// the minimum is within 10..=100 percent. An accepted config registers a
/// sale in Preparing that keeps it as sent; a refused one fails with
/// `InvalidConfig` (6216). The refusal is checked by running the
/// constructor in the frame of an already registered sale, as registering
/// cannot return an error, and that sale must keep its own config.
fn check_constructor(config: SaleConfig) {
    let s = setup_preparing_in(Env::new_with_config(EnvTestConfig {
        capture_snapshot_at_drop: false,
    }));
    let valid = config.price > 0
        && (MIN_COOLING_OFF_SECS..=MAX_COOLING_OFF_SECS).contains(&config.cooling_off_secs)
        && (10..=100).contains(&config.min_success_percent);
    let powers = PowerHolders {
        owner: s.owner.clone(),
        pauser: s.platform.clone(),
        upgrader: s.platform.clone(),
    };
    let contracts = Contracts {
        token: s.token.address.clone(),
        payment_asset: s.usdc.address.clone(),
        allowlist: s.allowlist.address.clone(),
    };
    if valid {
        let id = s.e.register(OfferSale, (powers, contracts, config.clone()));
        let sale = crate::OfferSaleClient::new(&s.e, &id);
        assert_eq!(sale.config(), config);
        assert_eq!(sale.state(), SaleState::Preparing);
    } else {
        let kept = s.client.config();
        let r = s.e.try_as_contract::<(), soroban_sdk::Error>(&s.id, || {
            OfferSale::__constructor(&s.e, powers, contracts, config.clone())
        });
        assert_eq!(
            r,
            Err(Ok(OfferSaleError::InvalidConfig.into())),
            "{config:?}"
        );
        assert_eq!(s.client.config(), kept);
    }
}

/// Prices on both sides of zero, the extremes included.
fn sale_price() -> impl Strategy<Value = i128> {
    prop_oneof![
        3 => 1i128..=i128::MAX,
        1 => Just(1i128),
        1 => Just(i128::MAX),
        1 => Just(0i128),
        1 => i128::MIN..=0,
    ]
}

/// Cooling-off windows inside the bounds, exactly at each, one past each,
/// and anywhere outside.
fn cooling_off() -> impl Strategy<Value = u64> {
    prop_oneof![
        3 => MIN_COOLING_OFF_SECS..=MAX_COOLING_OFF_SECS,
        1 => Just(MIN_COOLING_OFF_SECS),
        1 => Just(MAX_COOLING_OFF_SECS),
        1 => Just(MIN_COOLING_OFF_SECS - 1),
        1 => Just(MAX_COOLING_OFF_SECS + 1),
        1 => 0..MIN_COOLING_OFF_SECS,
        1 => MAX_COOLING_OFF_SECS + 1..=u64::MAX,
    ]
}

/// Minimum percentages inside 10..=100, at 10 and 100, at 9 and 101, and
/// anywhere outside.
fn min_success_percent() -> impl Strategy<Value = u32> {
    prop_oneof![
        3 => 10u32..=100,
        1 => Just(10u32),
        1 => Just(100u32),
        1 => Just(9u32),
        1 => Just(101u32),
        1 => 0u32..10,
        1 => 101u32..=u32::MAX,
    ]
}

proptest! {
    #[test]
    fn the_constructor_accepts_exactly_the_valid_configs(
        price in sale_price(),
        cooling_off_secs in cooling_off(),
        min_success_percent in min_success_percent(),
    ) {
        check_constructor(SaleConfig {
            price,
            cooling_off_secs,
            min_success_percent,
        });
    }

    #[test]
    fn random_sequences_keep_the_sale_consistent((prefix, tail) in sequence()) {
        run(&prefix, &tail);
    }
}
