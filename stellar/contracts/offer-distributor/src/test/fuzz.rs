//! Input-property fuzzing: one `distribute` with a random payout list,
//! checked against a plain model of what the contract documents. Either
//! every listed amount reaches its recipient and the owner is debited by
//! their sum, or the call fails with the documented code and nothing
//! changes. A paid id is refused the second time.
//!
//! The model and the checks are plain functions (`expected`, `snapshot`,
//! `check`) so a cargo-fuzz target could drive them too.
extern crate std;

use proptest::prelude::*;
use soroban_sdk::{testutils::EnvTestConfig, Address, Env};

use super::{code, err, setup_in, Setup, FUNDS};

/// Asset codes (the SAC's) and OpenZeppelin's pause code.
const ASSET_BALANCE: u32 = 10;
const TRUSTLINE_MISSING: u32 = 13;
const ENFORCED_PAUSE: u32 = 1000;

/// Distributor codes.
const EMPTY_BATCH: u32 = 6303;
const BATCH_TOO_LARGE: u32 = 6304;
const NON_POSITIVE_AMOUNT: u32 = 6305;
const INVALID_RECIPIENT: u32 = 6306;
const ALREADY_PAID: u32 = 6307;
const AMOUNT_OVERFLOW: u32 = 6308;

/// Recipient indexes into `Parties::all`.
const ALICE: usize = 0;
const BOB: usize = 1;
/// Funded like the owner, so a payout to it adds to an existing balance.
const STRANGER: usize = 2;
/// The owner paying itself.
const OWNER: usize = 3;
/// A classic account with an authorized USDC trustline.
const TRUSTED: usize = 4;
/// A classic account with no trustline: the asset refuses it.
const NO_TRUSTLINE: usize = 5;
/// The distributor itself: refused by the contract (6306).
const DISTRIBUTOR: usize = 6;
/// The asset's own contract: refused by the contract (6306).
const ASSET: usize = 7;
const N: usize = 8;

/// The parties whose balances the checks read: every recipient that can
/// ever be paid. The ones the asset cannot report on are left out.
const WATCHED: [usize; 6] = [ALICE, BOB, STRANGER, OWNER, TRUSTED, DISTRIBUTOR];

/// One random `distribute`. Recipients are indexes into the party list.
#[derive(Clone, Debug)]
pub struct Input {
    pub paused: bool,
    /// The id was already paid by an earlier distribution.
    pub id_reused: bool,
    pub legs: std::vec::Vec<(usize, i128)>,
}

/// The fuzz environment: the usual setup plus the extra recipients.
pub struct Fuzz<'a> {
    pub s: Setup<'a>,
    pub parties: [Address; N],
}

/// The id the fuzzed distribution uses; `PRIOR` is the one paid before it.
const ID: u8 = 1;
const PRIOR: u8 = 2;

impl Fuzz<'_> {
    pub fn new(input: &Input) -> Self {
        let e = Env::new_with_config(EnvTestConfig {
            capture_snapshot_at_drop: false,
        });
        let s = setup_in(e);
        let trusted = s.create_account_with_trustline(1);
        let no_trustline = s.create_account(2);
        let parties = [
            s.alice.clone(),
            s.bob.clone(),
            s.stranger.clone(),
            s.owner.clone(),
            trusted,
            no_trustline,
            s.id.clone(),
            s.usdc.address.clone(),
        ];
        // The earlier distribution pays alice 1 stroop under `PRIOR`, and
        // the fuzzed one reuses that id when asked to.
        s.distribute(PRIOR, &[(&s.alice, 1)]);
        if input.paused {
            s.client.pause(&s.pauser);
        }
        Fuzz { s, parties }
    }

    fn id(&self, input: &Input) -> u8 {
        if input.id_reused {
            PRIOR
        } else {
            ID
        }
    }

    pub fn apply(&self, input: &Input) -> Result<(), soroban_sdk::Error> {
        let legs: std::vec::Vec<(&Address, i128)> = input
            .legs
            .iter()
            .map(|(r, a)| (&self.parties[*r], *a))
            .collect();
        match self.s.try_distribute(self.id(input), &legs) {
            Ok(_) => Ok(()),
            failed => Err(err(failed)),
        }
    }

    /// What the checks compare: watched balances and both ids' markers.
    pub fn snapshot(&self) -> State {
        State {
            balances: WATCHED.map(|p| self.s.usdc.balance(&self.parties[p])),
            id_paid: self.s.client.is_paid(&self.s.dist(ID)),
            prior_paid: self.s.client.is_paid(&self.s.dist(PRIOR)),
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct State {
    pub balances: [i128; WATCHED.len()],
    pub id_paid: bool,
    pub prior_paid: bool,
}

/// What the contract documents for `input`, from the state `Fuzz::new`
/// leaves: the code the call fails with, or the balance each party gains
/// (negative for the owner) when it pays.
pub fn expected(input: &Input, before: &State) -> Result<[i128; N], u32> {
    if input.paused {
        return Err(ENFORCED_PAUSE);
    }
    if input.legs.is_empty() {
        return Err(EMPTY_BATCH);
    }
    if input.legs.len() > crate::MAX_PAYOUTS as usize {
        return Err(BATCH_TOO_LARGE);
    }
    if input.id_reused {
        return Err(ALREADY_PAID);
    }
    // Every leg is validated, in order, before any transfer.
    let mut total = 0i128;
    for &(recipient, amount) in &input.legs {
        if amount <= 0 {
            return Err(NON_POSITIVE_AMOUNT);
        }
        if recipient == DISTRIBUTOR || recipient == ASSET {
            return Err(INVALID_RECIPIENT);
        }
        total = total.checked_add(amount).ok_or(AMOUNT_OVERFLOW)?;
    }
    // Then the transfers, in order: the asset debits the owner first, then
    // credits the recipient.
    let mut owner = before.balances[WATCHED.iter().position(|&p| p == OWNER).unwrap()];
    let mut delta = [0i128; N];
    for &(recipient, amount) in &input.legs {
        if owner < amount {
            return Err(ASSET_BALANCE);
        }
        if recipient == NO_TRUSTLINE {
            return Err(TRUSTLINE_MISSING);
        }
        if recipient != OWNER {
            owner -= amount;
            delta[OWNER] -= amount;
            delta[recipient] += amount;
        }
    }
    Ok(delta)
}

/// Runs `input` once and checks the outcome against `expected`; after a
/// paid distribution, sends the same one again and checks it is refused.
pub fn check(input: &Input) -> Result<(), TestCaseError> {
    let f = Fuzz::new(input);
    let before = f.snapshot();
    prop_assert!(before.prior_paid);
    let outcome = f.apply(input);
    let after = f.snapshot();
    match expected(input, &before) {
        Err(want) => {
            prop_assert_eq!(outcome, Err(code(want)));
            prop_assert_eq!(&after, &before, "a refused distribution changed state");
        }
        Ok(delta) => {
            prop_assert_eq!(outcome, Ok(()));
            let want = WATCHED.map(|p| delta[p]);
            for (i, p) in WATCHED.iter().enumerate() {
                prop_assert_eq!(
                    after.balances[i] - before.balances[i],
                    want[i],
                    "party {} gained the wrong amount",
                    p
                );
            }
            prop_assert!(after.id_paid);
            // The same distribution again is refused and moves nothing.
            prop_assert_eq!(f.apply(input), Err(code(ALREADY_PAID)));
            prop_assert_eq!(f.snapshot(), after);
        }
    }
    Ok(())
}

/// A recipient, mostly one the contract and the asset accept.
fn recipient() -> impl Strategy<Value = usize> {
    prop_oneof![
        8 => prop_oneof![Just(ALICE), Just(BOB), Just(STRANGER), Just(TRUSTED)],
        1 => Just(OWNER),
        1 => Just(NO_TRUSTLINE),
        1 => prop_oneof![Just(DISTRIBUTOR), Just(ASSET)],
    ]
}

/// An amount, mostly a valid one small enough that a few fit the owner's
/// funds and several do not.
fn amount() -> impl Strategy<Value = i128> {
    prop_oneof![
        16 => 1..=FUNDS / 4,
        1 => Just(0i128),
        1 => i128::MIN..0,
        1 => FUNDS + 1..=FUNDS * 2,
        1 => i128::MAX / 2..=i128::MAX,
    ]
}

fn input() -> impl Strategy<Value = Input> {
    (
        prop::bool::weighted(0.05),
        prop::bool::weighted(0.05),
        prop_oneof![
            1 => Just(0usize),
            20 => 1usize..=8,
            2 => 9usize..=32,
        ]
        .prop_flat_map(|len| proptest::collection::vec((recipient(), amount()), len)),
    )
        .prop_map(|(paused, id_reused, legs)| Input {
            paused,
            id_reused,
            legs,
        })
}

proptest! {
    #[test]
    fn any_payout_list_pays_exactly_its_amounts_or_changes_nothing(input in input()) {
        check(&input)?;
    }
}
