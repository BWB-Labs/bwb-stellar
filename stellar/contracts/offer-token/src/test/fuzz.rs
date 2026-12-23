//! Stateful fuzzing: random sequences of calls by random actors, each
//! checked against a plain model of the token after every step. The model
//! predicts each call's outcome, success or the exact error code (the
//! token's own, OpenZeppelin's fungible or pause errors), and the call must
//! return it.
//!
//! The model and the checks are plain functions (`Fuzz::apply`,
//! `Fuzz::check_invariants`, `Fuzz::check_full_state`) so a cargo-fuzz
//! target could drive them too.
use proptest::prelude::*;
use soroban_sdk::{
    testutils::{Address as _, EnvTestConfig},
    Address, Env,
};

use super::{code, err, setup_in, Setup, SUPPLY};
use crate::OfferTokenError;

/// OpenZeppelin's fungible and pause errors.
const INSUFFICIENT_BALANCE: u32 = 100;
const INSUFFICIENT_ALLOWANCE: u32 = 101;
const LESS_THAN_ZERO: u32 = 103;
const ENFORCED_PAUSE: u32 = 1000;
const EXPECTED_PAUSE: u32 = 1001;

/// Every account that can ever hold a balance is an actor, so the balances
/// summed over the actors are all the balances there are.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Actor {
    Admin,
    XferAdmin,
    Pauser,
    Sale,
    Listed,
    Alice,
    Bob,
    /// An investor who starts with nothing.
    Carol,
}

const ACTORS: [Actor; 8] = [
    Actor::Admin,
    Actor::XferAdmin,
    Actor::Pauser,
    Actor::Sale,
    Actor::Listed,
    Actor::Alice,
    Actor::Bob,
    Actor::Carol,
];
const ACTOR_COUNT: usize = ACTORS.len();

/// The accounts that may be approved as spenders, kept few so the full
/// allowance table stays cheap to read.
const SPENDERS: [Actor; 3] = [Actor::Listed, Actor::Bob, Actor::Carol];
const SPENDER_COUNT: usize = SPENDERS.len();

impl Actor {
    /// Its place in `ACTORS`, which indexes every per-actor array.
    fn index(self) -> usize {
        self as usize
    }

    /// Its place in `SPENDERS`, which indexes the allowance table.
    fn spender_slot(self) -> usize {
        SPENDERS
            .iter()
            .position(|s| *s == self)
            .expect("not a spender")
    }
}

/// Ledger an approval lives until. The fuzz never moves the clock.
const LIVE_UNTIL: u32 = 1_000;

/// One call to the token. Spenders are always one of `SPENDERS`.
#[derive(Clone, Debug)]
enum Op {
    Transfer {
        from: Actor,
        to: Actor,
        amount: i128,
    },
    TransferFrom {
        spender: Actor,
        from: Actor,
        to: Actor,
        amount: i128,
    },
    Approve {
        owner: Actor,
        spender: Actor,
        amount: i128,
    },
    AdminTransfer {
        caller: Actor,
        from: Actor,
        to: Actor,
        amount: i128,
    },
    Burn {
        from: Actor,
        amount: i128,
    },
    SetWhitelist {
        caller: Actor,
        account: Actor,
        allowed: bool,
    },
    Pause {
        caller: Actor,
    },
    Unpause {
        caller: Actor,
    },
}

/// The token's state as read through its client.
#[derive(Clone, Debug, PartialEq, Eq)]
struct State {
    balances: [i128; ACTOR_COUNT],
    supply: i128,
    paused: bool,
    /// `allowances[owner][slot]` is what `SPENDERS[slot]` may spend of
    /// `owner`'s.
    allowances: [[i128; SPENDER_COUNT]; ACTOR_COUNT],
    listed: [bool; ACTOR_COUNT],
}

/// The part of `State` read after every step.
#[derive(Clone, Debug, PartialEq, Eq)]
struct View {
    balances: [i128; ACTOR_COUNT],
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

    /// The state after `op` as the contract documents it, or the code of
    /// the error the token must refuse it with. The checks run in the
    /// contract's order, since the first that fails names the error.
    fn step(&self, op: &Op) -> Result<State, u32> {
        use OfferTokenError as E;
        let mut next = self.clone();
        match *op {
            Op::Transfer { from, to, amount } => {
                self.ordinary_transfer_allowed(from, to)?;
                next.move_balance(from, to, amount)?;
            }
            Op::TransferFrom {
                spender,
                from,
                to,
                amount,
            } => {
                self.ordinary_transfer_allowed(from, to)?;
                if amount < 0 {
                    return Err(LESS_THAN_ZERO);
                }
                let allowance = &mut next.allowances[from.index()][spender.spender_slot()];
                if *allowance < amount {
                    return Err(INSUFFICIENT_ALLOWANCE);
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
                    return Err(LESS_THAN_ZERO);
                }
                next.allowances[owner.index()][spender.spender_slot()] = amount;
            }
            Op::AdminTransfer {
                caller,
                from,
                to,
                amount,
            } => {
                // Ignores pause and the whitelist.
                if caller != Actor::XferAdmin {
                    return Err(E::NotXferAdmin as u32);
                }
                if from == to || amount <= 0 {
                    return Err(E::InvalidAdminTransfer as u32);
                }
                next.move_balance(from, to, amount)?;
            }
            Op::Burn { from, amount } => {
                if self.paused {
                    return Err(ENFORCED_PAUSE);
                }
                if from != Actor::Sale {
                    return Err(E::BurnDisabled as u32);
                }
                if amount < 0 {
                    return Err(LESS_THAN_ZERO);
                }
                if self.balances[from.index()] < amount {
                    return Err(INSUFFICIENT_BALANCE);
                }
                next.balances[from.index()] -= amount;
                next.supply -= amount;
            }
            Op::SetWhitelist {
                caller,
                account,
                allowed,
            } => {
                if caller != Actor::Admin {
                    return Err(E::NotAdmin as u32);
                }
                next.listed[account.index()] = allowed;
            }
            Op::Pause { caller } => {
                if !matches!(caller, Actor::Admin | Actor::Pauser) {
                    return Err(E::NotPauser as u32);
                }
                if self.paused {
                    return Err(ENFORCED_PAUSE);
                }
                next.paused = true;
            }
            Op::Unpause { caller } => {
                if caller != Actor::Admin {
                    return Err(E::NotAdmin as u32);
                }
                if !self.paused {
                    return Err(EXPECTED_PAUSE);
                }
                next.paused = false;
            }
        }
        Ok(next)
    }

    /// An ordinary transfer needs the token unpaused and a whitelisted
    /// sender or recipient.
    fn ordinary_transfer_allowed(&self, from: Actor, to: Actor) -> Result<(), u32> {
        if self.paused {
            return Err(ENFORCED_PAUSE);
        }
        if !self.listed[from.index()] && !self.listed[to.index()] {
            return Err(OfferTokenError::TransferNotWhitelisted as u32);
        }
        Ok(())
    }

    /// OpenZeppelin's balance update: a non-negative amount the sender
    /// holds.
    fn move_balance(&mut self, from: Actor, to: Actor, amount: i128) -> Result<(), u32> {
        if amount < 0 {
            return Err(LESS_THAN_ZERO);
        }
        if self.balances[from.index()] < amount {
            return Err(INSUFFICIENT_BALANCE);
        }
        self.balances[from.index()] -= amount;
        self.balances[to.index()] += amount;
        Ok(())
    }
}

/// A deployed token, its actors and the model it is checked against.
struct Fuzz<'a> {
    s: Setup<'a>,
    actors: [Address; ACTOR_COUNT],
    model: State,
}

impl Fuzz<'_> {
    /// The token from `setup()` (alice and bob hold 100 each), in an
    /// environment that writes no test snapshot: one per case is noise.
    fn new() -> Self {
        let e = Env::new_with_config(EnvTestConfig {
            capture_snapshot_at_drop: false,
        });
        let s = setup_in(e);
        let carol = Address::generate(&s.e);
        // In `ACTORS` order, which is `Actor::index`.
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
        let mut balances = [0; ACTOR_COUNT];
        balances[Actor::Sale.index()] = SUPPLY - 200;
        balances[Actor::Alice.index()] = 100;
        balances[Actor::Bob.index()] = 100;
        let mut listed = [false; ACTOR_COUNT];
        listed[Actor::Sale.index()] = true;
        listed[Actor::Listed.index()] = true;
        let model = State {
            balances,
            supply: SUPPLY,
            paused: false,
            allowances: [[0; SPENDER_COUNT]; ACTOR_COUNT],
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
                core::array::from_fn(|slot| c.allowance(&a[o], &a[SPENDERS[slot].index()]))
            }),
            listed: core::array::from_fn(|i| c.is_transfer_whitelisted(&a[i])),
        }
    }

    /// The account of `actor`.
    fn address(&self, actor: Actor) -> &Address {
        &self.actors[actor.index()]
    }

    /// Sends `op` to the token, checks the outcome is the one the model
    /// predicts (success, or the exact error), then checks the invariants.
    fn apply(&mut self, op: &Op) {
        let before = self.model.clone();
        let expected = before.step(op);
        let outcome = self.call(op);
        assert_eq!(
            outcome,
            expected.as_ref().map(|_| ()).map_err(|n| code(*n)),
            "{op:?}"
        );
        if let Ok(next) = expected {
            self.model = next;
        }
        self.check_invariants(&before, op, outcome.is_ok());
    }

    /// What the call returned.
    fn call(&self, op: &Op) -> Result<(), soroban_sdk::Error> {
        let c = &self.s.client;
        let a = |actor: Actor| self.address(actor);
        macro_rules! outcome {
            ($r:expr) => {
                match $r {
                    Ok(Ok(_)) => Ok(()),
                    failed => Err(err(failed)),
                }
            };
        }
        match *op {
            Op::Transfer { from, to, amount } => outcome!(c.try_transfer(a(from), a(to), &amount)),
            Op::TransferFrom {
                spender,
                from,
                to,
                amount,
            } => outcome!(c.try_transfer_from(a(spender), a(from), a(to), &amount)),
            Op::Approve {
                owner,
                spender,
                amount,
            } => outcome!(c.try_approve(a(owner), a(spender), &amount, &LIVE_UNTIL)),
            Op::AdminTransfer {
                caller,
                from,
                to,
                amount,
            } => outcome!(c.try_admin_transfer(a(from), a(to), &amount, a(caller))),
            Op::Burn { from, amount } => outcome!(c.try_burn(a(from), &amount)),
            Op::SetWhitelist {
                caller,
                account,
                allowed,
            } => outcome!(c.try_set_transfer_whitelist(a(account), &allowed, a(caller))),
            Op::Pause { caller } => outcome!(c.try_pause(a(caller))),
            Op::Unpause { caller } => outcome!(c.try_unpause(a(caller))),
        }
    }

    /// Checked after every step, on balances, supply, pause and the entry
    /// `op` touched. `before` is the state before `op`, which the token
    /// matched.
    fn check_invariants(&self, before: &State, op: &Op, ok: bool) {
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
        match *op {
            Op::TransferFrom { spender, from, .. }
            | Op::Approve {
                owner: from,
                spender,
                ..
            } => assert_eq!(
                c.allowance(self.address(from), self.address(spender)),
                self.model.allowances[from.index()][spender.spender_slot()],
                "allowance disagrees after {op:?}"
            ),
            Op::SetWhitelist { account, .. } => assert_eq!(
                c.is_transfer_whitelisted(self.address(account)),
                self.model.listed[account.index()],
                "whitelist disagrees after {op:?}"
            ),
            _ => {}
        }
    }

    /// Every balance, allowance and whitelist entry matches the model.
    fn check_full_state(&self) {
        assert_eq!(self.state(), self.model, "token and model disagree");
    }
}

fn actor() -> impl Strategy<Value = Actor> {
    prop::sample::select(&ACTORS[..])
}

fn spender() -> impl Strategy<Value = Actor> {
    prop::sample::select(&SPENDERS[..])
}

/// Power holders get picked often enough that privileged calls succeed.
fn caller() -> impl Strategy<Value = Actor> {
    prop_oneof![
        2 => Just(Actor::Admin),
        2 => Just(Actor::XferAdmin),
        1 => Just(Actor::Pauser),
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
        1 => (prop_oneof![3 => Just(Actor::Sale), 1 => actor()], amount())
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
        ops in proptest::collection::vec(op(), 1..=11)
    ) {
        let mut f = Fuzz::new();
        for op in &ops {
            f.apply(op);
        }
        f.check_full_state();
    }
}
