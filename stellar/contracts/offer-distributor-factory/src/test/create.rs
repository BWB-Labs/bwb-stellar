//! Creation, who may create, the stored platform address and failures.
use soroban_sdk::{
    testutils::{Address as _, Events as _, MockAuth, MockAuthInvoke},
    Address, BytesN, Event as _, IntoVal, Symbol,
};

use super::{emitted, err, setup};
use crate::events::{Configured, Created, PlatformSet};
use crate::{FactoryError, DISTRIBUTOR};
use factory_core::events::WasmHashSet;

#[test]
fn the_constructor_stores_everything() {
    let s = setup();
    assert_eq!(s.client.owner(), s.owner);
    assert_eq!(s.client.platform(), s.platform);
    assert_eq!(s.client.schema_version(), 1);
    assert_eq!(
        s.client.wasm_hash(&Symbol::new(&s.e, DISTRIBUTOR)),
        Some(s.hash.clone())
    );
    assert!(!s.client.is_deployer(&s.owner));
}

#[test]
fn the_constructor_emits_the_hash_then_configured() {
    let e = soroban_sdk::Env::default();
    let owner = Address::generate(&e);
    let platform = Address::generate(&e);
    let hash = BytesN::from_array(&e, &[1; 32]);
    let id = e.register(
        crate::OfferDistributorFactory,
        (owner.clone(), platform.clone(), hash.clone()),
    );
    assert_eq!(
        emitted(&e, &id),
        [
            WasmHashSet {
                name: Symbol::new(&e, DISTRIBUTOR),
                hash,
            }
            .to_xdr(&e, &id),
            Configured { owner, platform }.to_xdr(&e, &id),
        ]
    );
}

#[test]
fn create_deploys_a_distributor_with_the_given_owner_and_the_stored_platform() {
    let s = setup();
    let salt = s.salt(1);
    let predicted = s.client.distributor_address(&salt);
    let id = s.create(&salt);
    assert_eq!(id, predicted);

    let ev = Created {
        salt,
        distributor: id.clone(),
    };
    assert_eq!(emitted(&s.e, &s.id), [ev.to_xdr(&s.e, &s.id)]);
    assert_eq!(
        s.e.events().all().events().last().unwrap(),
        &ev.to_xdr(&s.e, &s.id)
    );
    assert!(!emitted(&s.e, &id).is_empty());

    let powers = s.distributor(&id).powers();
    assert_eq!(powers.owner, s.treasury);
    assert_eq!(powers.pauser, s.platform);
    assert_eq!(powers.upgrader, s.platform);
    assert!(!s.distributor(&id).paused());
}

#[test]
fn different_salts_give_separate_distributors() {
    let s = setup();
    let first = s.create(&s.salt(1));
    let second = s.create(&s.salt(2));
    assert_ne!(first, second);
    assert!(s.exists(&first));
    assert!(s.exists(&second));
}

/// A call sent twice cannot create a second distributor.
#[test]
fn a_salt_already_used_fails() {
    let s = setup();
    let id = s.create(&s.salt(1));
    assert!(s
        .client
        .try_create(&s.salt(1), &s.stranger, &s.hot_key)
        .is_err());
    assert_eq!(s.distributor(&id).powers().owner, s.treasury);
}

#[test]
fn an_account_that_is_not_a_deployer_cannot_create() {
    let s = setup();
    for caller in [&s.stranger, &s.owner, &s.platform, &s.treasury] {
        assert_eq!(
            err(s.client.try_create(&s.salt(1), &s.treasury, caller)),
            FactoryError::NotDeployer.into()
        );
    }
    assert!(!s.exists(&s.client.distributor_address(&s.salt(1))));

    s.client.set_deployer(&s.hot_key, &false);
    assert_eq!(
        err(s.client.try_create(&s.salt(1), &s.treasury, &s.hot_key)),
        FactoryError::NotDeployer.into()
    );
}

/// Naming a deployer as `caller` is not enough: it has to sign, and its
/// signature over `create` is all the call needs.
#[test]
fn a_deployer_must_sign_the_creation() {
    let s = setup();
    let salt = s.salt(1);
    s.e.mock_auths(&[]);
    assert!(s.client.try_create(&salt, &s.treasury, &s.hot_key).is_err());
    assert!(!s.exists(&s.client.distributor_address(&salt)));

    s.e.mock_auths(&[MockAuth {
        address: &s.hot_key,
        invoke: &MockAuthInvoke {
            contract: &s.id,
            fn_name: "create",
            args: (salt.clone(), s.treasury.clone(), s.hot_key.clone()).into_val(&s.e),
            sub_invokes: &[],
        },
    }]);
    assert!(s.exists(&s.create(&salt)));
}

#[test]
fn a_new_platform_reaches_only_later_distributors() {
    let s = setup();
    let old = s.create(&s.salt(1));
    let new_platform = Address::generate(&s.e);

    s.client.set_platform(&new_platform);
    let ev = PlatformSet {
        platform: new_platform.clone(),
    };
    assert_eq!(emitted(&s.e, &s.id), [ev.to_xdr(&s.e, &s.id)]);
    assert_eq!(s.client.platform(), new_platform);

    let new = s.create(&s.salt(2));
    assert_eq!(s.distributor(&new).powers().upgrader, new_platform);
    assert_eq!(s.distributor(&new).powers().pauser, new_platform);
    assert_eq!(s.distributor(&old).powers().upgrader, s.platform);
}

/// A deployer creates and changes nothing.
#[test]
fn only_the_owner_changes_the_platform() {
    let s = setup();
    let other = Address::generate(&s.e);
    for caller in [&s.hot_key, &s.stranger, &s.platform] {
        s.e.mock_auths(&[MockAuth {
            address: caller,
            invoke: &MockAuthInvoke {
                contract: &s.id,
                fn_name: "set_platform",
                args: (other.clone(),).into_val(&s.e),
                sub_invokes: &[],
            },
        }]);
        assert!(s.client.try_set_platform(&other).is_err());
    }
    assert_eq!(s.client.platform(), s.platform);
}

/// A hash that was never uploaded is accepted by the setter and fails the
/// next creation.
#[test]
fn a_hash_that_was_never_uploaded_fails_the_creation() {
    let s = setup();
    s.client.set_wasm_hash(
        &Symbol::new(&s.e, DISTRIBUTOR),
        &BytesN::from_array(&s.e, &[7; 32]),
    );
    assert!(s
        .client
        .try_create(&s.salt(1), &s.treasury, &s.hot_key)
        .is_err());
    assert!(!s.exists(&s.client.distributor_address(&s.salt(1))));
}
