//! Input-property fuzzing of `create`: random salts, owners and callers,
//! one creation per case, through the factory's client.
//!
//! The distributor's constructor takes any addresses, so no argument makes
//! a creation fail; only the salt and the caller can.
//!
//! The checks are plain functions (`check_created`, `check_nothing_at`) so
//! a cargo-fuzz target could drive them too.
use proptest::prelude::*;
use soroban_sdk::{
    testutils::{Address as _, EnvTestConfig},
    Address, BytesN, Env,
};

use super::{code, deployment_failed, err, setup_in, Setup};
use crate::FactoryError;

/// A factory in an environment that writes no snapshot when dropped, which
/// would otherwise cost more than the case itself.
fn fuzz_setup<'a>() -> Setup<'a> {
    setup_in(Env::new_with_config(EnvTestConfig {
        capture_snapshot_at_drop: false,
    }))
}

/// An account passed to or calling `create`: a fresh one or one of the
/// parties the factory already knows.
#[derive(Clone, Copy, Debug)]
enum Party {
    Fresh,
    Owner,
    Platform,
    HotKey,
    Factory,
}

impl Party {
    fn address(self, s: &Setup) -> Address {
        match self {
            Party::Fresh => Address::generate(&s.e),
            Party::Owner => s.owner.clone(),
            Party::Platform => s.platform.clone(),
            Party::HotKey => s.hot_key.clone(),
            Party::Factory => s.id.clone(),
        }
    }
}

/// Who calls `create` without being a deployer.
#[derive(Clone, Copy, Debug)]
enum Outsider {
    Party(Party),
    /// The hot key after the owner removed it.
    RemovedDeployer,
}

impl Outsider {
    /// Makes the outsider one, removing the hot key as deployer for
    /// `RemovedDeployer`, and returns its address.
    fn set_up(self, s: &Setup) -> Address {
        match self {
            Outsider::Party(p) => p.address(s),
            Outsider::RemovedDeployer => {
                s.client.set_deployer(&s.hot_key, &false);
                s.hot_key.clone()
            }
        }
    }
}

/// Who may own a distributor: anyone.
fn owner() -> impl Strategy<Value = Party> {
    prop_oneof![
        Just(Party::Fresh),
        Just(Party::Owner),
        Just(Party::Platform),
        Just(Party::HotKey),
        Just(Party::Factory),
    ]
}

/// Who is not a deployer.
fn outsider() -> impl Strategy<Value = Outsider> {
    prop_oneof![
        Just(Outsider::Party(Party::Fresh)),
        Just(Outsider::Party(Party::Owner)),
        Just(Outsider::Party(Party::Platform)),
        Just(Outsider::Party(Party::Factory)),
        Just(Outsider::RemovedDeployer),
    ]
}

/// The distributor at `id` is where `salt` says, both by the factory's
/// prediction and by the host's derivation from the factory's address, and
/// is owned by `owner` with the stored platform as pauser and upgrader.
fn check_created(s: &Setup, salt: &BytesN<32>, owner: &Address, id: &Address) {
    assert_eq!(*id, s.client.distributor_address(salt));
    let derived =
        s.e.deployer()
            .with_address(s.id.clone(), salt.clone())
            .deployed_address();
    assert_eq!(*id, derived);
    let powers = s.distributor(id).powers();
    assert_eq!(powers.owner, *owner);
    assert_eq!(powers.pauser, s.platform);
    assert_eq!(powers.upgrader, s.platform);
}

/// No contract exists at the address `salt` gives.
fn check_nothing_at(s: &Setup, salt: &BytesN<32>) {
    assert!(!s.exists(&s.client.distributor_address(salt)));
}

proptest! {
    /// A creation lands at the address the salt predicts, owned as asked;
    /// sending the same salt again, whatever the owner, is refused as a
    /// failed deployment and leaves the first distributor as it was.
    #[test]
    fn a_distributor_lands_where_its_salt_says_and_only_once(
        salt in any::<[u8; 32]>(),
        first in owner(),
        again in owner(),
    ) {
        let s = fuzz_setup();
        let salt = BytesN::from_array(&s.e, &salt);
        let owner = first.address(&s);
        check_nothing_at(&s, &salt);

        let id = s
            .client
            .try_create(&salt, &owner, &s.hot_key)
            .expect("any owner is accepted")
            .unwrap();
        check_created(&s, &salt, &owner, &id);

        let other = again.address(&s);
        prop_assert_eq!(
            err(s.client.try_create(&salt, &other, &s.hot_key)),
            deployment_failed()
        );
        check_created(&s, &salt, &owner, &id);
    }

    /// Only a deployer creates: anyone else is refused with 6500 and
    /// nothing is created.
    #[test]
    fn a_caller_that_is_not_a_deployer_is_refused(
        salt in any::<[u8; 32]>(),
        owner in owner(),
        who in outsider(),
    ) {
        let s = fuzz_setup();
        let salt = BytesN::from_array(&s.e, &salt);
        let owner = owner.address(&s);
        let caller = who.set_up(&s);
        prop_assert_eq!(
            err(s.client.try_create(&salt, &owner, &caller)),
            code(FactoryError::NotDeployer as u32)
        );
        check_nothing_at(&s, &salt);
    }
}
