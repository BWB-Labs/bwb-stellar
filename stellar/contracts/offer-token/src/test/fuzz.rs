//! Stateful fuzzing: random sequences of calls by random actors, each
//! checked against a plain model of the token after every step.
//!
//! The model and the checks are plain functions (`Fuzz::apply`,
//! `Fuzz::check_invariants`, `Fuzz::check_full_state`) so a cargo-fuzz
//! target could drive them too.
use proptest::prelude::*;
use soroban_sdk::{
    testutils::{Address as _, EnvTestConfig},
    Address, Env,
};

use super::{setup_in, Setup, SUPPLY};

/// Actor indexes. Every account that can ever hold a balance is one of them,
/// so the balances summed over the actors are all the balances there are.
const ADMIN: usize = 0;
const XFER_ADMIN: usize = 1;
const PAUSER: usize = 2;
const SALE: usize = 3;
const LISTED: usize = 4;
const ALICE: usize = 5;
const BOB: usize = 6;
/// An investor who starts with nothing.
const CAROL: usize = 7;
const N: usize = 8;

/// The accounts that may be approved as spenders, kept few so the full
/// allowance table stays cheap to read.
const SPENDERS: [usize; 3] = [LISTED, BOB, CAROL];
const S: usize = SPENDERS.len();

/// Ledger an approval lives until. The fuzz never moves the clock.
const LIVE_UNTIL: u32 = 1_000;

/// One call to the token. Actors and spenders are indexes into the actor list and
/// `SPENDERS`.
#[derive(Clone, Debug)]
pub enum Op {
    Transfer {
        from: usize,
        to: usize,
        amount: i128,
    },
    TransferFrom {
        spender: usize,
        from: usize,
        to: usize,
        amount: i128,
    },
    Approve {
        owner: usize,
        spender: usize,
        amount: i128,
    },
    AdminTransfer {
        caller: usize,
        from: usize,
        to: usize,
        amount: i128,
    },
    Burn {
        from: usize,
        amount: i128,
    },
    SetWhitelist {
        caller: usize,
        account: usize,
        allowed: bool,
    },
    Pause {
        caller: usize,
    },
    Unpause {
        caller: usize,
    },
}

/// The token's state as read through its client.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct State {
    balances: [i128; N],
    supply: i128,
    paused: bool,
    /// `allowances[owner][s]` is what `SPENDERS[s]` may spend of `owner`'s.
    allowances: [[i128; S]; N],
    listed: [bool; N],
}

/// The part of `State` read after every step.
#[derive(Clone, Debug, PartialEq, Eq)]
struct View {
    balances: [i128; N],
    supply: i128,
    paused: bool,
}

impl State {
    fn view(&self) -> View {
        View {
            balances: self.balances,
            supply: self.supply,
            paused: self.paused,
        }
    }

    /// The state after `op` as the contract documents it, or `None` if the
    /// token must refuse it.
    fn step(&self, op: &Op) -> Option<State> {
        let mut next = self.clone();
        match *op {
            Op::Transfer { from, to, amount } => {
                self.ordinary_transfer_allowed(from, to, amount)?;
                next.move_balance(from, to, amount)?;
            }
            Op::TransferFrom {
                spender,
                from,
                to,
                amount,
            } => {
                self.ordinary_transfer_allowed(from, to, amount)?;
                let allowance = &mut next.allowances[from][spender];
                if *allowance < amount {
                    return None;
                }
                *allowance -= amount;
                next.move_balance(from, to, amount)?;
            }
            Op::Approve {
                owner,
                spender,
                amount,
            } => {
                // Allowed while paused.
                if amount < 0 {
                    return None;
                }
                next.allowances[owner][spender] = amount;
            }
            Op::AdminTransfer {
                caller,
                from,
                to,
                amount,
            } => {
                // Ignores pause and the whitelist.
                if caller != XFER_ADMIN || from == to || amount <= 0 {
                    return None;
                }
                next.move_balance(from, to, amount)?;
            }
            Op::Burn { from, amount } => {
                if self.paused || from != SALE || amount < 0 || self.balances[from] < amount {
                    return None;
                }
                next.balances[from] -= amount;
                next.supply -= amount;
            }
            Op::SetWhitelist {
                caller,
                account,
                allowed,
            } => {
                if caller != ADMIN {
                    return None;
                }
                next.listed[account] = allowed;
            }
            Op::Pause { caller } => {
                if !(caller == ADMIN || caller == PAUSER) || self.paused {
                    return None;
                }
                next.paused = true;
            }
            Op::Unpause { caller } => {
                if caller != ADMIN || !self.paused {
                    return None;
                }
                next.paused = false;
            }
        }
        Some(next)
    }

    /// An ordinary transfer needs the token unpaused, a non-negative amount
    /// and a whitelisted sender or recipient.
    fn ordinary_transfer_allowed(&self, from: usize, to: usize, amount: i128) -> Option<()> {
        let either_listed = self.listed[from] || self.listed[to];
        (!self.paused && amount >= 0 && either_listed).then_some(())
    }

    fn move_balance(&mut self, from: usize, to: usize, amount: i128) -> Option<()> {
        if self.balances[from] < amount {
            return None;
        }
        self.balances[from] -= amount;
        self.balances[to] += amount;
        Some(())
    }
}

/// A deployed token, its actors and the model it is checked against.
pub struct Fuzz<'a> {
    s: Setup<'a>,
    actors: [Address; N],
    model: State,
}

impl Default for Fuzz<'_> {
    fn default() -> Self {
        Self::new()
    }
}

impl Fuzz<'_> {
    /// The token from `setup()` (alice and bob hold 100 each), in an
    /// environment that writes no test snapshot: one per case is noise.
    pub fn new() -> Self {
        let e = Env::new_with_config(EnvTestConfig {
            capture_snapshot_at_drop: false,
        });
        let s = setup_in(e);
        let carol = Address::generate(&s.e);
        let actors = [
            s.admin.clone(),
            s.xfer_admin.clone(),
            s.pauser.clone(),
            s.sale.clone(),
            s.listed.clone(),
            s.alice.clone(),
            s.bob.clone(),
            carol,
        ];
        let mut balances = [0; N];
        balances[SALE] = SUPPLY - 200;
        balances[ALICE] = 100;
        balances[BOB] = 100;
        let mut listed = [false; N];
        listed[SALE] = true;
        listed[LISTED] = true;
        let model = State {
            balances,
            supply: SUPPLY,
            paused: false,
            allowances: [[0; S]; N],
            listed,
        };
        let f = Fuzz { s, actors, model };
        f.check_full_state();
        f
    }

    fn view(&self) -> View {
        let c = &self.s.client;
        View {
            balances: core::array::from_fn(|i| c.balance(&self.actors[i])),
            supply: c.total_supply(),
            paused: c.paused(),
        }
    }

    fn state(&self) -> State {
        let c = &self.s.client;
        let a = &self.actors;
        let View {
            balances,
            supply,
            paused,
        } = self.view();
        State {
            balances,
            supply,
            paused,
            allowances: core::array::from_fn(|o| {
                core::array::from_fn(|s| c.allowance(&a[o], &a[SPENDERS[s]]))
            }),
            listed: core::array::from_fn(|i| c.is_transfer_whitelisted(&a[i])),
        }
    }

    /// Sends `op` to the token, checks it succeeded or failed as the model
    /// says, then checks the invariants.
    pub fn apply(&mut self, op: &Op) {
        let before = self.model.clone();
        let expected = before.step(op);
        let ok = self.call(op);
        assert_eq!(
            ok,
            expected.is_some(),
            "{op:?} should {}",
            if expected.is_some() {
                "succeed"
            } else {
                "fail"
            }
        );
        if let Some(next) = expected {
            self.model = next;
        }
        self.check_invariants(&before, op, ok);
    }

    /// Whether the call went through.
    fn call(&self, op: &Op) -> bool {
        let c = &self.s.client;
        let a = &self.actors;
        let sp = |i: usize| &a[SPENDERS[i]];
        match *op {
            Op::Transfer { from, to, amount } => c.try_transfer(&a[from], &a[to], &amount).is_ok(),
            Op::TransferFrom {
                spender,
                from,
                to,
                amount,
            } => c
                .try_transfer_from(sp(spender), &a[from], &a[to], &amount)
                .is_ok(),
            Op::Approve {
                owner,
                spender,
                amount,
            } => c
                .try_approve(&a[owner], sp(spender), &amount, &LIVE_UNTIL)
                .is_ok(),
            Op::AdminTransfer {
                caller,
                from,
                to,
                amount,
            } => c
                .try_admin_transfer(&a[from], &a[to], &amount, &a[caller])
                .is_ok(),
            Op::Burn { from, amount } => c.try_burn(&a[from], &amount).is_ok(),
            Op::SetWhitelist {
                caller,
                account,
                allowed,
            } => c
                .try_set_transfer_whitelist(&a[account], &allowed, &a[caller])
                .is_ok(),
            Op::Pause { caller } => c.try_pause(&a[caller]).is_ok(),
            Op::Unpause { caller } => c.try_unpause(&a[caller]).is_ok(),
        }
    }

    /// Checked after every step, on balances, supply, pause and the entry
    /// `op` touched. `before` is the state before `op`, which the token
    /// matched.
    pub fn check_invariants(&self, before: &State, op: &Op, ok: bool) {
        let now = self.view();
        let sum: i128 = now.balances.iter().sum();
        assert_eq!(sum, now.supply, "balances do not add up to the supply");
        assert!(now.supply <= SUPPLY, "the supply grew");
        if !ok {
            assert_eq!(now, before.view(), "refused {op:?} changed the state");
        }
        if now.supply != before.supply {
            assert!(
                ok && matches!(op, Op::Burn { .. }),
                "{op:?} changed the supply"
            );
        }
        if before.paused && now.balances != before.balances {
            assert!(
                matches!(op, Op::AdminTransfer { .. }),
                "{op:?} moved tokens while paused"
            );
        }
        assert_eq!(now, self.model.view(), "token and model disagree");
        self.check_touched_entry(op);
    }

    /// The allowance or whitelist entry `op` writes matches the model.
    fn check_touched_entry(&self, op: &Op) {
        let c = &self.s.client;
        let a = &self.actors;
        match *op {
            Op::TransferFrom { spender, from, .. }
            | Op::Approve {
                owner: from,
                spender,
                ..
            } => assert_eq!(
                c.allowance(&a[from], &a[SPENDERS[spender]]),
                self.model.allowances[from][spender],
                "allowance disagrees after {op:?}"
            ),
            Op::SetWhitelist { account, .. } => assert_eq!(
                c.is_transfer_whitelisted(&a[account]),
                self.model.listed[account],
                "whitelist disagrees after {op:?}"
            ),
            _ => {}
        }
    }

    /// Every balance, allowance and whitelist entry matches the model.
    pub fn check_full_state(&self) {
        assert_eq!(self.state(), self.model, "token and model disagree");
    }
}

fn actor() -> impl Strategy<Value = usize> {
    0..N
}

fn spender() -> impl Strategy<Value = usize> {
    0..S
}

/// Power holders get picked often enough that privileged calls succeed.
fn caller() -> impl Strategy<Value = usize> {
    prop_oneof![
        2 => Just(ADMIN),
        2 => Just(XFER_ADMIN),
        1 => Just(PAUSER),
        2 => actor(),
    ]
}

/// Mostly small amounts, so balances and allowances run out and refusals
/// happen, with a few negative ones.
fn amount() -> impl Strategy<Value = i128> {
    prop_oneof![9 => 0i128..=120, 1 => -3i128..0]
}

fn op() -> impl Strategy<Value = Op> {
    prop_oneof![
        4 => (actor(), actor(), amount()).prop_map(|(from, to, amount)| Op::Transfer { from, to, amount }),
        3 => (spender(), actor(), actor(), amount()).prop_map(|(spender, from, to, amount)| {
            Op::TransferFrom { spender, from, to, amount }
        }),
        3 => (actor(), spender(), amount()).prop_map(|(owner, spender, amount)| {
            Op::Approve { owner, spender, amount }
        }),
        2 => (caller(), actor(), actor(), amount()).prop_map(|(caller, from, to, amount)| {
            Op::AdminTransfer { caller, from, to, amount }
        }),
        1 => (prop_oneof![3 => Just(SALE), 1 => actor()], amount())
            .prop_map(|(from, amount)| Op::Burn { from, amount }),
        2 => (caller(), actor(), any::<bool>()).prop_map(|(caller, account, allowed)| {
            Op::SetWhitelist { caller, account, allowed }
        }),
        1 => caller().prop_map(|caller| Op::Pause { caller }),
        1 => caller().prop_map(|caller| Op::Unpause { caller }),
    ]
}

proptest! {
    #[test]
    fn any_sequence_of_calls_by_any_actors_keeps_the_token_consistent(
        ops in proptest::collection::vec(op(), 1..12)
    ) {
        let mut f = Fuzz::new();
        for op in &ops {
            f.apply(op);
        }
        f.check_full_state();
    }
}
