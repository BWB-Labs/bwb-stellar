//! Stateful fuzzing: random sequences of deposits, claims sent by a third
//! party, withdrawals, quota moves and pauses, by random actors, with the
//! invariants checked after every step. The model predicts each call's
//! outcome, success or the exact error code (the distributor's own, the
//! pause's, the token's or the payment asset's), and a refused call must
//! leave every observable balance and record as it was.
//!
//! The operation model (`apply`) and the checks (`check_invariants`) are
//! plain functions over a `Fuzz` value, so another driver (a cargo-fuzz
//! target) can reuse them; the `proptest!` block only generates the input.
//!
//! Two runs. The first lets quotas leave the desk at any time, which the
//! distributor document's operating rule forbids after the first deposit;
//! it checks only what must hold whatever the token does. The second keeps
//! the rule and also checks each holder's pay against an exact share worked
//! out deposit by deposit, independent of the contract's counter. That check
//! stays under the rule because, outside it, a holder can be paid again on
//! quotas that reach it after a claim, which the distributor document
//! accepts.
extern crate std;

use proptest::prelude::*;
use soroban_sdk::{
    testutils::{Address as _, EnvTestConfig},
    Address, Env, Vec,
};

use super::{code, err, setup_with_supply_in, Setup, FUNDS};
use crate::{OfferHoldingsDistributorError as E, MAGNITUDE, MAX_HOLDERS};

/// OpenZeppelin's pause errors.
const ENFORCED_PAUSE: u32 = 1000;
const EXPECTED_PAUSE: u32 = 1001;
/// The Stellar Asset Contract's error for a balance too low to pay.
const ASSET_BALANCE: u32 = 10;
/// The offering token's error for a balance too low to transfer.
const TOKEN_BALANCE: u32 = 100;
/// The offering token's error for a transfer between two accounts off its
/// whitelist.
const NOT_WHITELISTED: u32 = 6000;

/// The holders the fuzzer moves quotas to and claims for. The last one is a
/// classic account created without a USDC trustline, so its claims are
/// skipped until `AddTrustline` runs.
const HOLDERS: usize = 4;
/// The classic account number of the holder without a trustline.
const NO_TRUSTLINE: u32 = 1;

/// Who sends a privileged call.
#[derive(Clone, Copy, Debug)]
enum Actor {
    Owner,
    Pauser,
    Upgrader,
    Stranger,
    /// A holder: alice.
    Alice,
    Desk,
}

#[derive(Clone, Debug)]
enum Op {
    Deposit {
        actor: Actor,
        amount: i128,
    },
    /// A claim for these holders (indices into `HOLDERS`, `HOLDERS` itself
    /// for the whitelisted desk), duplicates kept.
    Claim {
        holders: std::vec::Vec<usize>,
    },
    /// A claim for an empty list or one longer than `MAX_HOLDERS`.
    ClaimBadLength {
        empty: bool,
    },
    Withdraw {
        actor: Actor,
        amount: i128,
    },
    Pause {
        actor: Actor,
    },
    Unpause {
        actor: Actor,
    },
    /// The desk hands quotas to a holder, as a release would.
    Give {
        to: usize,
        quotas: i128,
    },
    /// A holder sends quotas back to the desk.
    Return {
        from: usize,
        quotas: i128,
    },
    /// A holder sends quotas to another holder: the token refuses it.
    Transfer {
        from: usize,
        to: usize,
        quotas: i128,
    },
    AddTrustline,
}

/// What the test knows independently of the contract's own records.
struct Model {
    supply: i128,
    /// Whether quotas may leave the desk only before the first deposit.
    operating_rule: bool,
    deposited: i128,
    withdrawn: i128,
    deposits: i128,
    /// What one quota has earned from the deposits so far, times
    /// `MAGNITUDE`, each deposit's share rounded down: worked out here from
    /// the amounts deposited and the supply, not read from the contract.
    per_quota: i128,
    paused: bool,
    has_trustline: bool,
    /// Per holder, the sum over deposits of amount × the holder's balance
    /// at that deposit: its exact share, times the supply.
    share_times_supply: [i128; HOLDERS],
    /// Per holder, whether its balance changed after the first deposit.
    moved_after_deposit: [bool; HOLDERS],
}

/// Every balance and record a call could change.
#[derive(Clone, Debug, Default, PartialEq)]
struct Snapshot {
    pot: i128,
    per_quota: i128,
    paused: bool,
    owner_usdc: i128,
    desk_quotas: i128,
    desk_usdc: i128,
    quotas: [i128; HOLDERS],
    credited: [i128; HOLDERS],
    usdc: [i128; HOLDERS],
}

struct Fuzz<'a> {
    s: Setup<'a>,
    holders: [Address; HOLDERS],
    model: Model,
    /// The state after the last step: nothing changes between steps.
    last: Snapshot,
}

impl Fuzz<'_> {
    fn new(supply: i128, operating_rule: bool) -> Self {
        // One environment per case: none writes a test snapshot.
        let e = Env::new_with_config(EnvTestConfig {
            capture_snapshot_at_drop: false,
        });
        let s = setup_with_supply_in(e, supply);
        let carol = Address::generate(&s.e);
        let dave = s.create_account(NO_TRUSTLINE);
        let holders = [s.alice.clone(), s.bob.clone(), carol, dave];
        let mut f = Fuzz {
            last: Snapshot::default(),
            s,
            holders,
            model: Model {
                supply,
                operating_rule,
                deposited: 0,
                withdrawn: 0,
                deposits: 0,
                per_quota: 0,
                paused: false,
                has_trustline: false,
                share_times_supply: [0; HOLDERS],
                moved_after_deposit: [false; HOLDERS],
            },
        };
        f.last = f.snapshot();
        f
    }

    fn actor(&self, actor: Actor) -> Address {
        match actor {
            Actor::Owner => self.s.owner.clone(),
            Actor::Pauser => self.s.pauser.clone(),
            Actor::Upgrader => self.s.upgrader.clone(),
            Actor::Stranger => self.s.stranger.clone(),
            Actor::Alice => self.s.alice.clone(),
            Actor::Desk => self.s.desk.clone(),
        }
    }

    /// A holder's USDC; zero for an account without a trustline.
    fn usdc_of(&self, holder: &Address) -> i128 {
        match self.s.usdc.try_balance(holder) {
            Ok(Ok(balance)) => balance,
            _ => 0,
        }
    }

    fn snapshot(&self) -> Snapshot {
        let s = &self.s;
        Snapshot {
            pot: s.pot(),
            per_quota: s.client.cumulative_per_quota(),
            paused: s.client.paused(),
            owner_usdc: s.usdc.balance(&s.owner),
            desk_quotas: s.token.balance(&s.desk),
            desk_usdc: s.usdc.balance(&s.desk),
            quotas: self.holders.each_ref().map(|h| s.token.balance(h)),
            credited: self.holders.each_ref().map(|h| s.client.credited(h)),
            usdc: self.holders.each_ref().map(|h| self.usdc_of(h)),
        }
    }
}

/// Fails with `error` when `refused` holds.
fn unless(refused: bool, error: u32) -> Result<(), u32> {
    if refused {
        Err(error)
    } else {
        Ok(())
    }
}

/// The outcome the model predicts for `op` from the state `before`:
/// success, or the code of the first check that fails, in the contract's
/// order.
fn expected(m: &Model, op: &Op, before: &Snapshot) -> Result<(), u32> {
    let owner_only = |actor: &Actor| unless(!matches!(actor, Actor::Owner), E::NotOwner as u32);
    match op {
        Op::Deposit { actor, amount } => {
            unless(m.paused, ENFORCED_PAUSE)?;
            owner_only(actor)?;
            unless(*amount <= 0, E::NonPositiveAmount as u32)?;
            unless(*amount > before.owner_usdc, ASSET_BALANCE)
        }
        Op::Claim { .. } => unless(m.paused, ENFORCED_PAUSE),
        Op::ClaimBadLength { empty } => {
            unless(m.paused, ENFORCED_PAUSE)?;
            Err(if *empty {
                E::EmptyBatch as u32
            } else {
                E::BatchTooLarge as u32
            })
        }
        Op::Withdraw { actor, amount } => {
            owner_only(actor)?;
            unless(*amount <= 0, E::NonPositiveAmount as u32)?;
            unless(*amount > before.pot, ASSET_BALANCE)
        }
        Op::Pause { actor } => {
            let may = matches!(actor, Actor::Owner | Actor::Pauser);
            unless(!may, E::NotPauser as u32)?;
            unless(m.paused, ENFORCED_PAUSE)
        }
        Op::Unpause { actor } => {
            owner_only(actor)?;
            unless(!m.paused, EXPECTED_PAUSE)
        }
        Op::Give { quotas, .. } => unless(*quotas > before.desk_quotas, TOKEN_BALANCE),
        Op::Return { from, quotas } => unless(*quotas > before.quotas[*from], TOKEN_BALANCE),
        Op::Transfer { .. } => Err(NOT_WHITELISTED),
        Op::AddTrustline => Ok(()),
    }
}

/// What a successful claim for `list` (indices into `HOLDERS`, `HOLDERS`
/// for the desk) must pay each holder, worked out from the model's own
/// counter and the balances before the call. Each listed holder, in order,
/// is owed what its quotas have earned less what it was paid; it is paid
/// that in full when it is owed something, is not the whitelisted desk,
/// can hold the asset (has a trustline) and the pot still covers it, and
/// is skipped otherwise. A repeat in the list is owed nothing.
fn claim_pays(m: &Model, list: &[usize], before: &Snapshot) -> [i128; HOLDERS] {
    let mut pot = before.pot;
    let mut credited = before.credited;
    let mut paid = [0; HOLDERS];
    for &i in list {
        if i >= HOLDERS {
            continue;
        }
        let earned = before.quotas[i]
            .checked_mul(m.per_quota)
            .expect("the fuzz amounts keep a share within an i128")
            / MAGNITUDE;
        let owed = earned - credited[i];
        let can_hold = i + 1 != HOLDERS || m.has_trustline;
        if owed <= 0 || !can_hold || owed > pot {
            continue;
        }
        pot -= owed;
        credited[i] = earned;
        paid[i] += owed;
    }
    paid
}

/// Runs `op`, checks its outcome is the one the model predicts (success,
/// or the exact error) and that a refused call changed nothing. Updates the
/// model.
fn apply(f: &mut Fuzz, op: &Op) {
    let before = f.last.clone();
    let m = &f.model;
    let s = &f.s;
    macro_rules! outcome {
        ($r:expr) => {
            match $r {
                Ok(Ok(_)) => Ok(()),
                failed => Err(err(failed)),
            }
        };
    }
    let outcome = match op {
        Op::Deposit { actor, amount } => outcome!(s.client.try_deposit(amount, &f.actor(*actor))),
        Op::Claim { holders } => {
            // What the contract itself says each listed holder can get must
            // agree with the model, so a claim that pays less than this
            // amount pays less than the holder is owed.
            for &i in holders.iter().filter(|&&i| i < HOLDERS) {
                let owed = (before.quotas[i] * m.per_quota / MAGNITUDE - before.credited[i]).max(0);
                assert_eq!(
                    s.client.claimable(&f.holders[i]),
                    owed,
                    "claimable of holder {i}"
                );
            }
            let list = holders
                .iter()
                .map(|&i| f.holders.get(i).unwrap_or(&s.desk))
                .collect::<std::vec::Vec<_>>();
            let r = outcome!(s.client.try_claim(&s.holders(&list)));
            if r.is_ok() {
                assert!(s.e.auths().is_empty(), "a claim needs no signature");
            }
            r
        }
        Op::ClaimBadLength { empty } => {
            let mut list = Vec::new(&s.e);
            if !*empty {
                for i in 0..=MAX_HOLDERS {
                    list.push_back(f.holders[i as usize % HOLDERS].clone());
                }
            }
            outcome!(s.client.try_claim(&list))
        }
        Op::Withdraw { actor, amount } => {
            outcome!(s
                .client
                .try_withdraw(&s.usdc.address, amount, &f.actor(*actor)))
        }
        Op::Pause { actor } => outcome!(s.client.try_pause(&f.actor(*actor))),
        Op::Unpause { actor } => outcome!(s.client.try_unpause(&f.actor(*actor))),
        Op::Give { to, quotas } => {
            if m.operating_rule && m.deposits > 0 {
                return;
            }
            outcome!(s.token.try_transfer(&s.desk, &f.holders[*to], quotas))
        }
        Op::Return { from, quotas } => {
            outcome!(s.token.try_transfer(&f.holders[*from], &s.desk, quotas))
        }
        Op::Transfer { from, to, quotas } => {
            outcome!(s
                .token
                .try_transfer(&f.holders[*from], &f.holders[*to], quotas))
        }
        Op::AddTrustline => {
            if !m.has_trustline {
                s.add_trustline(NO_TRUSTLINE);
                f.model.has_trustline = true;
            }
            return;
        }
    };
    assert_eq!(outcome, expected(m, op, &before).map_err(code), "{op:?}");
    let ok = outcome.is_ok();
    let after = f.snapshot();
    if !ok {
        assert_eq!(before, after, "a refused {op:?} changed state");
        return;
    }
    f.last = after.clone();
    check_step(f, op, &before, &after);
    let m = &mut f.model;
    match op {
        Op::Deposit { amount, .. } => {
            m.deposited += amount;
            m.deposits += 1;
            m.per_quota += amount * MAGNITUDE / m.supply;
            for i in 0..HOLDERS {
                m.share_times_supply[i] += amount * after.quotas[i];
            }
        }
        Op::Withdraw { amount, .. } => m.withdrawn += amount,
        Op::Pause { .. } => m.paused = true,
        Op::Unpause { .. } => m.paused = false,
        Op::Give { to: i, .. } | Op::Return { from: i, .. } if m.deposits > 0 => {
            m.moved_after_deposit[*i] = true;
        }
        _ => {}
    }
}

/// What a successful step must have done to the records it touched.
fn check_step(f: &Fuzz, op: &Op, before: &Snapshot, after: &Snapshot) {
    let m = &f.model;
    for i in 0..HOLDERS {
        assert!(
            after.credited[i] >= before.credited[i],
            "a holder's record went down"
        );
    }
    match op {
        Op::Claim { holders } => {
            // Each holder got exactly what the model says it must: all it
            // is owed, or nothing when it must be skipped.
            let paid = claim_pays(m, holders, before);
            assert_eq!(before.pot - after.pot, paid.iter().sum::<i128>(), "pot");
            for (i, &paid) in paid.iter().enumerate() {
                assert_eq!(
                    after.usdc[i] - before.usdc[i],
                    paid,
                    "holder {i} was not paid what it is owed"
                );
                assert_eq!(
                    after.credited[i] - before.credited[i],
                    paid,
                    "holder {i}'s record did not move by what it was paid"
                );
            }
        }
        _ => assert_eq!(
            after.credited, before.credited,
            "only a claim changes a record"
        ),
    }
}

/// What holds after any sequence of steps.
fn check_invariants(f: &Fuzz) {
    let m = &f.model;
    let now = &f.last;
    let paid: i128 = now.usdc.iter().sum();

    // Money: the pot is what came in less what left, and a holder holds
    // exactly what its record says it was paid, never more.
    assert_eq!(now.pot, m.deposited - m.withdrawn - paid, "pot");
    assert_eq!(now.owner_usdc, FUNDS - m.deposited + m.withdrawn, "owner");
    assert_eq!(
        now.usdc, now.credited,
        "a holder was paid outside its record"
    );
    assert!(paid <= m.deposited, "more claimed than deposited");

    // Quotas: nothing is minted or burnt.
    assert_eq!(now.desk_quotas + now.quotas.iter().sum::<i128>(), m.supply);

    // Rounding: each deposit rounds its share per quota down, by less than
    // one stroop per quota, and never up.
    let counted = now.per_quota * m.supply;
    assert!(counted <= m.deposited * MAGNITUDE, "the counter rounds up");
    assert!(
        m.deposited * MAGNITUDE - counted < m.deposits.max(1) * m.supply,
        "the counter loses more than the rounding"
    );
    assert_eq!(now.paused, m.paused);
    assert_eq!(now.per_quota, m.per_quota, "the counter");

    // A whitelisted account is never paid and has nothing to claim.
    assert_eq!(now.desk_usdc, 0, "the desk was paid");
    assert_eq!(f.s.client.claimable(&f.s.desk), 0);

    if !m.operating_rule {
        return;
    }
    // Under the rule a holder's balance never grows after the first
    // deposit, so each holder is paid no more than its exact share.
    for i in 0..HOLDERS {
        assert!(
            now.credited[i] * m.supply <= m.share_times_supply[i],
            "holder {i} was paid more than its share"
        );
    }
}

/// What holds at the end of a sequence: every holder is actually paid. The
/// distributor is unpaused, the holder without a trustline gets one, the
/// owner sends back whatever a withdrawal took from what holders are owed,
/// and a claim for every holder must then pay each all it is owed. Under
/// the operating rule, a holder whose quotas never moved after the first
/// deposit has then received all of its exact share but the rounding: less
/// than one stroop.
fn check_final(f: &mut Fuzz) {
    if f.model.paused {
        apply(
            f,
            &Op::Unpause {
                actor: Actor::Owner,
            },
        );
    }
    apply(f, &Op::AddTrustline);
    let owed: i128 = f.holders.iter().map(|h| f.s.client.claimable(h)).sum();
    let shortfall = owed - f.last.pot;
    if shortfall > 0 {
        // Outside the model's bookkeeping: only the claim below follows.
        f.s.usdc.transfer(&f.s.owner, &f.s.id, &shortfall);
        f.last = f.snapshot();
    }
    apply(
        f,
        &Op::Claim {
            holders: (0..HOLDERS).collect(),
        },
    );
    let m = &f.model;
    for (i, holder) in f.holders.iter().enumerate() {
        assert_eq!(f.s.client.claimable(holder), 0, "holder {i} was left owed");
        if !m.operating_rule || m.moved_after_deposit[i] {
            continue;
        }
        assert!(
            f.last.usdc[i] * m.supply + m.supply >= m.share_times_supply[i],
            "holder {i} received less than its share"
        );
    }
}

fn actor() -> impl Strategy<Value = Actor> {
    prop_oneof![
        4 => Just(Actor::Owner),
        1 => Just(Actor::Pauser),
        1 => Just(Actor::Upgrader),
        1 => Just(Actor::Stranger),
        1 => Just(Actor::Alice),
        1 => Just(Actor::Desk),
    ]
}

/// Amounts from refused ones through small ones, where the rounding shows,
/// to more than the owner holds.
fn amount() -> impl Strategy<Value = i128> {
    prop_oneof![
        1 => -2i128..=0,
        4 => 1i128..=5_000,
        4 => 1i128..=10_000_000_000,
        1 => (FUNDS - 2)..=(FUNDS + 2),
    ]
}

fn holder() -> impl Strategy<Value = usize> {
    0..HOLDERS
}

/// Quotas to move, sized against `supply` so holders end up with anything
/// from a sliver to all of it: a few, any part, an even split give or take
/// one, or every quota.
fn quotas(supply: i128) -> impl Strategy<Value = i128> {
    let even = supply / HOLDERS as i128;
    prop_oneof![
        2 => 1i128..=400,
        3 => 1i128..=supply,
        2 => (-1i128..=1).prop_map(move |off| (even + off).max(1)),
        1 => Just(supply),
    ]
}

fn give(supply: i128) -> impl Strategy<Value = Op> {
    (holder(), quotas(supply)).prop_map(|(to, quotas)| Op::Give { to, quotas })
}

fn op(supply: i128) -> impl Strategy<Value = Op> {
    prop_oneof![
        4 => (actor(), amount()).prop_map(|(actor, amount)| Op::Deposit { actor, amount }),
        4 => prop::collection::vec(0..=HOLDERS, 1..=5).prop_map(|holders| Op::Claim { holders }),
        1 => any::<bool>().prop_map(|empty| Op::ClaimBadLength { empty }),
        2 => (actor(), amount()).prop_map(|(actor, amount)| Op::Withdraw { actor, amount }),
        1 => actor().prop_map(|actor| Op::Pause { actor }),
        1 => actor().prop_map(|actor| Op::Unpause { actor }),
        3 => give(supply),
        2 => (holder(), quotas(supply)).prop_map(|(from, quotas)| Op::Return { from, quotas }),
        1 => (holder(), holder(), quotas(supply))
            .prop_map(|(from, to, quotas)| Op::Transfer { from, to, quotas }),
        1 => Just(Op::AddTrustline),
    ]
}

/// Supplies from one quota to a million, odd ones included, so the
/// division leaves dust.
fn supply() -> impl Strategy<Value = i128> {
    prop_oneof![Just(1i128), Just(7), Just(1_000), 1i128..=1_000_000]
}

/// Builds a distributor and runs `ops` on it, checking after each.
fn run(supply: i128, operating_rule: bool, setup_ops: &[Op], ops: &[Op]) {
    let mut f = Fuzz::new(supply, operating_rule);
    check_invariants(&f);
    for op in setup_ops.iter().chain(ops) {
        apply(&mut f, op);
        check_invariants(&f);
    }
    check_final(&mut f);
}

proptest! {
    /// Quotas move to and from the desk at any time; the money and the
    /// records stay consistent.
    #[test]
    fn any_sequence_keeps_the_money_and_the_records_consistent(
        (supply, ops) in supply().prop_flat_map(|supply| {
            (Just(supply), prop::collection::vec(op(supply), 1..=12))
        }),
    ) {
        run(supply, false, &[], &ops);
    }

    /// Quotas leave the desk only before the first deposit, as the
    /// operating rule requires; no holder is paid more than its share.
    #[test]
    fn under_the_operating_rule_no_holder_is_paid_more_than_its_share(
        (supply, gives, ops) in supply().prop_flat_map(|supply| {
            (
                Just(supply),
                prop::collection::vec(give(supply), 0..=3),
                prop::collection::vec(op(supply), 1..=10),
            )
        }),
    ) {
        run(supply, true, &gives, &ops);
    }
}
