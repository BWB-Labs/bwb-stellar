//! Input-property fuzzing of `create`: random salts, owners, tokens and
//! callers, one creation per case, through the factory's client.
//!
//! The distributor's constructor takes any addresses (it does not check
//! that `token` is an offer token), so no argument makes a creation fail;
//! only the salt and the caller can.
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

/// Any address: who may own a distributor, or be its token.
fn anyone() -> impl Strategy<Value = Party> {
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
/// is owned by `owner`, tied to `token`, and has the stored payment asset
/// and the stored platform as pauser and upgrader.
fn check_created(s: &Setup, salt: &BytesN<32>, owner: &Address, token: &Address, id: &Address) {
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
    let contracts = s.distributor(id).contracts();
    assert_eq!(contracts.token, *token);
    assert_eq!(contracts.payment_asset, s.payment_asset);
}

/// No contract exists at the address `salt` gives.
fn check_nothing_at(s: &Setup, salt: &BytesN<32>) {
    assert!(!s.exists(&s.client.distributor_address(salt)));
}

proptest! {
    /// A creation lands at the address the salt predicts, wired as asked;
    /// sending the same salt again, whatever the owner and token, is
    /// refused as a failed deployment and leaves the first distributor as
    /// it was.
    #[test]
    fn a_distributor_lands_where_its_salt_says_and_only_once(
        salt in any::<[u8; 32]>(),
        first in anyone(),
        first_token in anyone(),
        again in anyone(),
        again_token in anyone(),
    ) {
        let s = fuzz_setup();
        let salt = BytesN::from_array(&s.e, &salt);
        let owner = first.address(&s);
        let token = first_token.address(&s);
        check_nothing_at(&s, &salt);

        let id = s
            .client
            .try_create(&salt, &owner, &token, &s.hot_key)
            .expect("any owner and token are accepted")
            .unwrap();
        check_created(&s, &salt, &owner, &token, &id);

        let other = again.address(&s);
        let other_token = again_token.address(&s);
        prop_assert_eq!(
            err(s.client.try_create(&salt, &other, &other_token, &s.hot_key)),
            deployment_failed()
        );
        check_created(&s, &salt, &owner, &token, &id);
    }

    /// Only a deployer creates: anyone else is refused with 6500 and
    /// nothing is created.
    #[test]
    fn a_caller_that_is_not_a_deployer_is_refused(
        salt in any::<[u8; 32]>(),
        owner in anyone(),
        token in anyone(),
        who in outsider(),
    ) {
        let s = fuzz_setup();
        let salt = BytesN::from_array(&s.e, &salt);
        let owner = owner.address(&s);
        let token = token.address(&s);
        let caller = who.set_up(&s);
        prop_assert_eq!(
            err(s.client.try_create(&salt, &owner, &token, &caller)),
            code(FactoryError::NotDeployer as u32)
        );
        check_nothing_at(&s, &salt);
    }
}
