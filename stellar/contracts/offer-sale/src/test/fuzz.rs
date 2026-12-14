//! Stateful fuzzing: random sequences of calls by random actors against one
//! offering, beside a plain model of what the sale should hold. After every
//! step the contract must agree with the model and with its own accounting,
//! and a call the model expects to fail must fail and change nothing.
//!
//! `apply` and `check_invariants` are plain functions so another driver
//! (cargo-fuzz) could call them too.

extern crate std;

use proptest::prelude::*;
use std::{vec, vec::Vec as StdVec};

use soroban_sdk::{
    testutils::{Address as _, EnvTestConfig},
    Address, Env,
};

use super::{setup_in, Setup, COOLING_OFF, MIN_PERCENT, PRICE, SUPPLY};
use crate::SaleState;

/// What each investor holds in payment asset at the start: enough for the
/// whole supply, so a balance never limits a purchase.
const FUNDS: i128 = SUPPLY * PRICE;
/// alice and bob are on the allowlist; carol is funded but never allowed.
const INVESTORS: usize = 3;
const CAROL: usize = 2;

/// Who signs an owner- or pauser-gated call.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Actor {
    Owner,
    Platform,
    Investor(usize),
}

/// One call, or a move of the clock. Amounts given as a percentage are
/// taken of what the model says is available when the step runs, so they
/// land on both sides of the limit.
#[derive(Clone, Debug)]
pub enum Op {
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
pub struct Model {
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
pub struct Fuzz<'a> {
    pub s: Setup<'a>,
    pub investors: [Address; INVESTORS],
    /// Where payouts go.
    pub treasury: Address,
    pub model: Model,
}

impl Fuzz<'_> {
    pub fn new() -> Self {
        // Hundreds of cases: no ledger snapshot written per case.
        let s = setup_in(Env::new_with_config(EnvTestConfig {
            capture_snapshot_at_drop: false,
        }));
        let carol = Address::generate(&s.e);
        s.fund(&carol, FUNDS);
        let treasury = Address::generate(&s.e);
        let investors = [s.alice.clone(), s.bob.clone(), carol];
        let model = Model::new(s.e.ledger().timestamp());
        Fuzz {
            s,
            investors,
            treasury,
            model,
        }
    }

    fn period(&self) -> u32 {
        self.s.allowlist.allocation(&self.investors[0]).period
    }
}

impl Model {
    fn payout(&self, percent: i128) -> i128 {
        (self.raised - self.withdrawn) * percent / 100
    }

    fn token_withdrawal(&self, percent: i128) -> i128 {
        self.held() * percent / 100
    }

    /// The model after `op`, or `None` when the contract must refuse it.
    /// `period` is the allowlist's current period.
    fn step(&self, op: &Op, period: u32) -> Option<Model> {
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
                let ok = !self.paused
                    && self.state == SaleState::Active
                    && amount > 0
                    && amount / PRICE <= SUPPLY - self.sold
                    && self.live[i].len() < crate::MAX_PURCHASES as usize
                    && i != CAROL
                    && *extra == 0
                    && self.charged(i, period) + amount <= FUNDS;
                if !ok {
                    return None;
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
                if !open || !self.live[*i].iter().any(still_open) {
                    return None;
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
                if *caller != Actor::Owner
                    || self.state != SaleState::Active
                    || !self.meets_minimum()
                {
                    return None;
                }
                next.state = SaleState::Closing;
            }
            Op::Reopen(caller) => {
                if *caller != Actor::Owner
                    || self.state != SaleState::Closing
                    || self.sold == SUPPLY
                {
                    return None;
                }
                next.state = SaleState::Active;
            }
            Op::Cancel(caller) => {
                if *caller != Actor::Owner || !open {
                    return None;
                }
                next.state = SaleState::Failed;
            }
            Op::Finalize => {
                if self.state != SaleState::Closing
                    || self.now <= self.last_purchase_at + COOLING_OFF
                    || !self.meets_minimum()
                    || self.held() < self.sold
                {
                    return None;
                }
                next.burned += self.held() - self.sold;
                next.state = SaleState::Successful;
            }
            Op::Release(list) => {
                if self.paused
                    || self.state != SaleState::Successful
                    || list.len() > crate::MAX_RELEASE as usize
                {
                    return None;
                }
                for &i in list {
                    let live = core::mem::take(&mut next.live[i]);
                    next.released += live.iter().map(|b| b.tokens).sum::<i128>();
                    next.delivered[i].extend(live);
                }
            }
            Op::Refund(list) => {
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
                if self.state != SaleState::Failed
                    || list.len() > crate::MAX_REFUND as usize
                    || units > crate::REFUND_UNITS as usize
                {
                    return None;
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
                if *caller != Actor::Owner
                    || self.paused
                    || self.state != SaleState::Successful
                    || amount <= 0
                    || *to_sale
                    || amount > self.raised - self.withdrawn
                {
                    return None;
                }
                next.withdrawn += amount;
            }
            Op::WithdrawTokens { caller, percent } => {
                let amount = self.token_withdrawal(*percent);
                if *caller != Actor::Owner
                    || self.paused
                    || self.state != SaleState::Failed
                    || amount <= 0
                    || amount > self.held()
                {
                    return None;
                }
                next.tokens_withdrawn += amount;
            }
            Op::Pause(caller) => {
                if matches!(caller, Actor::Investor(_)) || self.paused {
                    return None;
                }
                next.paused = true;
            }
            Op::Unpause(caller) => {
                if *caller != Actor::Owner || !self.paused {
                    return None;
                }
                next.paused = false;
            }
            Op::Advance(secs) => next.now += secs,
        }
        Some(next)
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

    /// Makes the call `op` names and says whether it passed. Amounts come
    /// from the model as it stands before the step.
    fn call(&self, op: &Op) -> bool {
        let c = &self.s.client;
        let m = &self.model;
        macro_rules! passed {
            ($r:expr) => {
                matches!($r, Ok(Ok(_)))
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
                true
            }
        }
    }
}

/// Runs `op` on the contract and asks the model whether it should have
/// passed. A pass moves the model on; a refusal leaves it as it was, so the
/// next `check_invariants` proves the refused call changed nothing.
pub fn apply(f: &mut Fuzz, op: &Op) {
    let next = f.model.step(op, f.period());
    let passed = f.call(op);
    assert_eq!(
        passed,
        next.is_some(),
        "{op:?} {} on {:?}",
        if passed { "passed" } else { "failed" },
        f.model
    );
    if let Some(m) = next {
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
pub fn check_invariants(f: &Fuzz) {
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
    let period = f.period();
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
                assert!(r.purchases.len() <= crate::MAX_PURCHASES);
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
        assert_eq!(s.allowlist.allocation(who).consumed, m.charged(i, period));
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
        3 => investors(crate::MAX_RELEASE as usize).prop_map(Op::Release),
        3 => investors(crate::MAX_REFUND as usize).prop_map(Op::Refund),
        3 => withdraw_payment,
        3 => withdraw_tokens,
        1 => actor().prop_map(Op::Pause),
        1 => actor().prop_map(Op::Unpause),
    ]
}

/// A start for the random tail: nothing, or alice and bob holding at least
/// the minimum and the sale left Active, Closing, Successful or Failed. It
/// runs through `apply` like any other step, so it is checked too.
fn prefix() -> impl Strategy<Value = StdVec<Op>> {
    let buys = (400i128..=500, 350i128..=500).prop_map(|(a, b)| {
        vec![
            Op::Buy {
                investor: 0,
                tokens: a,
                extra: 0,
            },
            Op::Buy {
                investor: 1,
                tokens: b,
                extra: 0,
            },
        ]
    });
    let then = prop_oneof![
        Just(vec![]),
        Just(vec![Op::Close(Actor::Owner)]),
        Just(vec![
            Op::Close(Actor::Owner),
            Op::Advance(COOLING_OFF + 1),
            Op::Finalize,
        ]),
        Just(vec![Op::Cancel(Actor::Owner)]),
    ];
    prop_oneof![
        1 => Just(vec![]),
        4 => (buys, then).prop_map(|(mut ops, then)| {
            ops.extend(then);
            ops
        }),
    ]
}

/// A prefix, then up to 11 random steps.
fn sequence() -> impl Strategy<Value = StdVec<Op>> {
    (prefix(), prop::collection::vec(op(), 1..12)).prop_map(|(mut ops, tail)| {
        ops.extend(tail);
        ops
    })
}

proptest! {
    #[test]
    fn random_sequences_keep_the_sale_consistent(ops in sequence()) {
        let mut f = Fuzz::new();
        check_invariants(&f);
        for op in &ops {
            apply(&mut f, op);
            check_invariants(&f);
        }
    }
}
