//! Stateful fuzzing: random sequences of deposits, claims sent by a third
//! party, withdrawals, quota moves and pauses, by random actors, with the
//! invariants checked after every step. A call the model expects to fail
//! must fail and leave every observable balance and record as it was.
//!
//! The operation model (`apply`) and the checks (`check_invariants`) are
//! plain functions over a `Fuzz` value, so another driver (a cargo-fuzz
//! target) can reuse them; the `proptest!` block only generates the input.
//!
//! Two runs. The first lets quotas leave the desk at any time, which the
//! distributor document's operating rule forbids after the first deposit;
//! it checks only what must hold whatever the token does. The second keeps
//! the rule and also checks each holder's pay against an exact share worked
//! out deposit by deposit, independent of the contract's counter.
extern crate std;

use proptest::prelude::*;
use soroban_sdk::{
    testutils::{Address as _, EnvTestConfig},
    Address, Env, Vec,
};

use super::{setup_in, Setup, FUNDS};
use crate::{MAGNITUDE, MAX_HOLDERS};

/// The holders the fuzzer moves quotas to and claims for. The last one is a
/// classic account created without a USDC trustline, so its claims are
/// skipped until `AddTrustline` runs.
const HOLDERS: usize = 4;
/// The classic account number of the holder without a trustline.
const NO_TRUSTLINE: u32 = 1;

/// Who sends a privileged call.
#[derive(Clone, Copy, Debug)]
pub enum Actor {
    Owner,
    Pauser,
    Upgrader,
    Stranger,
    Holder,
    Desk,
}

#[derive(Clone, Debug)]
pub enum Op {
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
pub struct Model {
    supply: i128,
    /// Whether quotas may leave the desk only before the first deposit.
    operating_rule: bool,
    deposited: i128,
    withdrawn: i128,
    deposits: i128,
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
pub struct Snapshot {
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

pub struct Fuzz<'a> {
    pub s: Setup<'a>,
    pub holders: [Address; HOLDERS],
    pub model: Model,
    /// The state after the last step: nothing changes between steps.
    pub last: Snapshot,
}

impl Fuzz<'_> {
    pub fn new(supply: i128, operating_rule: bool) -> Self {
        // Thousands of environments per run: none writes a test snapshot.
        let e = Env::new_with_config(EnvTestConfig {
            capture_snapshot_at_drop: false,
        });
        let s = setup_in(e, supply);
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
            Actor::Holder => self.s.alice.clone(),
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

    pub fn snapshot(&self) -> Snapshot {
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

/// Runs `op`, checks it succeeded exactly when the model says it should,
/// and that a refused call changed nothing. Updates the model.
pub fn apply(f: &mut Fuzz, op: &Op) {
    let before = f.last.clone();
    let m = &f.model;
    let s = &f.s;
    let (ok, expected) = match op {
        Op::Deposit { actor, amount } => {
            let expected = !m.paused
                && matches!(actor, Actor::Owner)
                && *amount > 0
                && *amount <= before.owner_usdc;
            let r = s.client.try_deposit(amount, &f.actor(*actor));
            (r.is_ok(), expected)
        }
        Op::Claim { holders } => {
            let list = holders
                .iter()
                .map(|&i| f.holders.get(i).unwrap_or(&s.desk))
                .collect::<std::vec::Vec<_>>();
            let r = s.client.try_claim(&s.holders(&list));
            if r.is_ok() {
                assert!(s.e.auths().is_empty(), "a claim needs no signature");
            }
            (r.is_ok(), !m.paused && !holders.is_empty())
        }
        Op::ClaimBadLength { empty } => {
            let mut list = Vec::new(&s.e);
            if !*empty {
                for i in 0..=MAX_HOLDERS {
                    list.push_back(f.holders[i as usize % HOLDERS].clone());
                }
            }
            (s.client.try_claim(&list).is_ok(), false)
        }
        Op::Withdraw { actor, amount } => {
            let expected = matches!(actor, Actor::Owner) && *amount > 0 && *amount <= before.pot;
            let r = s
                .client
                .try_withdraw(&s.usdc.address, amount, &f.actor(*actor));
            (r.is_ok(), expected)
        }
        Op::Pause { actor } => {
            let expected = !m.paused && matches!(actor, Actor::Owner | Actor::Pauser);
            (s.client.try_pause(&f.actor(*actor)).is_ok(), expected)
        }
        Op::Unpause { actor } => {
            let expected = m.paused && matches!(actor, Actor::Owner);
            (s.client.try_unpause(&f.actor(*actor)).is_ok(), expected)
        }
        Op::Give { to, quotas } => {
            if m.operating_rule && m.deposits > 0 {
                return;
            }
            let expected = *quotas <= before.desk_quotas;
            let r = s.token.try_transfer(&s.desk, &f.holders[*to], quotas);
            (r.is_ok(), expected)
        }
        Op::Return { from, quotas } => {
            let expected = *quotas <= before.quotas[*from];
            let r = s.token.try_transfer(&f.holders[*from], &s.desk, quotas);
            (r.is_ok(), expected)
        }
        Op::Transfer { from, to, quotas } => {
            let r = s
                .token
                .try_transfer(&f.holders[*from], &f.holders[*to], quotas);
            (r.is_ok(), false)
        }
        Op::AddTrustline => {
            if !m.has_trustline {
                s.add_trustline(NO_TRUSTLINE);
                f.model.has_trustline = true;
            }
            return;
        }
    };
    assert_eq!(ok, expected, "{op:?} succeeded: {ok}, expected: {expected}");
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
    for i in 0..HOLDERS {
        assert!(
            after.credited[i] >= before.credited[i],
            "a holder's record went down"
        );
    }
    match op {
        Op::Claim { holders } => {
            for i in 0..HOLDERS {
                if holders.contains(&i) {
                    // Paid in full, or passed over with nothing recorded.
                    let claimable = f.s.client.claimable(&f.holders[i]);
                    assert!(
                        claimable == 0 || after.credited[i] == before.credited[i],
                        "holder {i} was paid in part"
                    );
                } else {
                    assert_eq!(after.credited[i], before.credited[i]);
                }
            }
        }
        _ => assert_eq!(
            after.credited, before.credited,
            "only a claim changes a record"
        ),
    }
}

/// What holds after any sequence of steps.
pub fn check_invariants(f: &Fuzz) {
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

/// What holds at the end of a sequence. Under the operating rule, a holder
/// whose quotas never moved after the first deposit can get all of its
/// exact share but the rounding: less than one stroop. Checked once, as
/// `claimable` is a call per holder.
pub fn check_final(f: &Fuzz) {
    let m = &f.model;
    if !m.operating_rule {
        return;
    }
    for i in 0..HOLDERS {
        if m.moved_after_deposit[i] {
            continue;
        }
        let claimable = f.s.client.claimable(&f.holders[i]);
        assert!(
            (f.last.credited[i] + claimable) * m.supply + m.supply >= m.share_times_supply[i],
            "holder {i} can get less than its share"
        );
    }
}

fn actor() -> impl Strategy<Value = Actor> {
    prop_oneof![
        4 => Just(Actor::Owner),
        1 => Just(Actor::Pauser),
        1 => Just(Actor::Upgrader),
        1 => Just(Actor::Stranger),
        1 => Just(Actor::Holder),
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

fn quotas() -> impl Strategy<Value = i128> {
    1i128..=400
}

fn op() -> impl Strategy<Value = Op> {
    prop_oneof![
        4 => (actor(), amount()).prop_map(|(actor, amount)| Op::Deposit { actor, amount }),
        4 => prop::collection::vec(0..=HOLDERS, 1..=5).prop_map(|holders| Op::Claim { holders }),
        1 => any::<bool>().prop_map(|empty| Op::ClaimBadLength { empty }),
        2 => (actor(), amount()).prop_map(|(actor, amount)| Op::Withdraw { actor, amount }),
        1 => actor().prop_map(|actor| Op::Pause { actor }),
        1 => actor().prop_map(|actor| Op::Unpause { actor }),
        3 => (holder(), quotas()).prop_map(|(to, quotas)| Op::Give { to, quotas }),
        2 => (holder(), quotas()).prop_map(|(from, quotas)| Op::Return { from, quotas }),
        1 => (holder(), holder(), quotas())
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
pub fn run(supply: i128, operating_rule: bool, setup_ops: &[Op], ops: &[Op]) {
    let mut f = Fuzz::new(supply, operating_rule);
    check_invariants(&f);
    for op in setup_ops.iter().chain(ops) {
        apply(&mut f, op);
        check_invariants(&f);
    }
    check_final(&f);
}

proptest! {
    /// Quotas move to and from the desk at any time; the money and the
    /// records stay consistent.
    #[test]
    fn any_sequence_keeps_the_money_and_the_records_consistent(
        supply in supply(),
        ops in prop::collection::vec(op(), 1..=12),
    ) {
        run(supply, false, &[], &ops);
    }

    /// Quotas leave the desk only before the first deposit, as the
    /// operating rule requires; no holder is paid more than its share.
    #[test]
    fn under_the_operating_rule_no_holder_is_paid_more_than_its_share(
        supply in supply(),
        gives in prop::collection::vec(
            (holder(), quotas()).prop_map(|(to, quotas)| Op::Give { to, quotas }),
            0..=3,
        ),
        ops in prop::collection::vec(op(), 1..=10),
    ) {
        run(supply, true, &gives, &ops);
    }
}
