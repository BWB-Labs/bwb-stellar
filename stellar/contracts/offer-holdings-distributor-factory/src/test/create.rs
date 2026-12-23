//! Creation, who may create, the stored values and failures.
use soroban_sdk::{
    testutils::{Address as _, Events as _, MockAuth, MockAuthInvoke},
    Address, BytesN, Event as _, IntoVal, Symbol,
};

use super::{emitted, err, setup};
use crate::events::{Configured, Created, PaymentAssetSet, PlatformSet};
use crate::{FactoryConfig, FactoryError, DISTRIBUTOR};
use factory_core::events::WasmHashSet;

#[test]
fn the_constructor_stores_everything() {
    let s = setup();
    assert_eq!(s.client.owner(), s.owner);
    assert_eq!(s.client.config().platform, s.platform);
    assert_eq!(s.client.config().payment_asset, s.payment_asset);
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
    let config = FactoryConfig {
        payment_asset: Address::generate(&e),
        platform: Address::generate(&e),
    };
    let hash = BytesN::from_array(&e, &[1; 32]);
    let id = e.register(
        crate::OfferHoldingsDistributorFactory,
        (owner.clone(), config.clone(), hash.clone()),
    );
    assert_eq!(
        emitted(&e, &id),
        [
            WasmHashSet {
                name: Symbol::new(&e, DISTRIBUTOR),
                hash,
            }
            .to_xdr(&e, &id),
            Configured {
                owner,
                payment_asset: config.payment_asset,
                platform: config.platform,
            }
            .to_xdr(&e, &id),
        ]
    );
}

#[test]
fn create_deploys_a_distributor_from_the_arguments_and_the_stored_values() {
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
    let contracts = s.distributor(&id).contracts();
    assert_eq!(contracts.token, s.token);
    assert_eq!(contracts.payment_asset, s.payment_asset);
    assert_eq!(s.distributor(&id).cumulative_per_quota(), 0);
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
        .try_create(&s.salt(1), &s.stranger, &s.token, &s.hot_key)
        .is_err());
    assert_eq!(s.distributor(&id).powers().owner, s.treasury);
}

#[test]
fn an_account_that_is_not_a_deployer_cannot_create() {
    let s = setup();
    for caller in [&s.stranger, &s.owner, &s.platform, &s.treasury] {
        assert_eq!(
            err(s
                .client
                .try_create(&s.salt(1), &s.treasury, &s.token, caller)),
            FactoryError::NotDeployer.into()
        );
    }
    assert!(!s.exists(&s.client.distributor_address(&s.salt(1))));

    s.client.set_deployer(&s.hot_key, &false);
    assert_eq!(
        err(s
            .client
            .try_create(&s.salt(1), &s.treasury, &s.token, &s.hot_key)),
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
    assert!(s
        .client
        .try_create(&salt, &s.treasury, &s.token, &s.hot_key)
        .is_err());
    assert!(!s.exists(&s.client.distributor_address(&salt)));

    s.e.mock_auths(&[MockAuth {
        address: &s.hot_key,
        invoke: &MockAuthInvoke {
            contract: &s.id,
            fn_name: "create",
            args: (
                salt.clone(),
                s.treasury.clone(),
                s.token.clone(),
                s.hot_key.clone(),
            )
                .into_val(&s.e),
            sub_invokes: &[],
        },
    }]);
    assert!(s.exists(&s.create(&salt)));
}

#[test]
fn new_stored_values_reach_only_later_distributors() {
    let s = setup();
    let old = s.create(&s.salt(1));
    let new_platform = Address::generate(&s.e);
    let new_asset = Address::generate(&s.e);

    s.client.set_platform(&new_platform);
    let ev = PlatformSet {
        platform: new_platform.clone(),
    };
    assert_eq!(emitted(&s.e, &s.id), [ev.to_xdr(&s.e, &s.id)]);
    s.client.set_payment_asset(&new_asset);
    let ev = PaymentAssetSet {
        payment_asset: new_asset.clone(),
    };
    assert_eq!(emitted(&s.e, &s.id), [ev.to_xdr(&s.e, &s.id)]);
    assert_eq!(
        s.client.config(),
        FactoryConfig {
            payment_asset: new_asset.clone(),
            platform: new_platform.clone(),
        }
    );

    let new = s.create(&s.salt(2));
    assert_eq!(s.distributor(&new).powers().upgrader, new_platform);
    assert_eq!(s.distributor(&new).powers().pauser, new_platform);
    assert_eq!(s.distributor(&new).contracts().payment_asset, new_asset);
    assert_eq!(s.distributor(&old).powers().upgrader, s.platform);
    assert_eq!(
        s.distributor(&old).contracts().payment_asset,
        s.payment_asset
    );
}

/// A deployer creates and changes nothing.
#[test]
fn only_the_owner_changes_the_stored_values() {
    let s = setup();
    let other = Address::generate(&s.e);
    let before = s.client.config();
    for caller in [&s.hot_key, &s.stranger, &s.platform] {
        for fn_name in ["set_platform", "set_payment_asset"] {
            s.e.mock_auths(&[MockAuth {
                address: caller,
                invoke: &MockAuthInvoke {
                    contract: &s.id,
                    fn_name,
                    args: (other.clone(),).into_val(&s.e),
                    sub_invokes: &[],
                },
            }]);
            let failed = match fn_name {
                "set_platform" => s.client.try_set_platform(&other).is_err(),
                _ => s.client.try_set_payment_asset(&other).is_err(),
            };
            assert!(failed, "{fn_name} went through");
        }
    }
    assert_eq!(s.client.config(), before);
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
        .try_create(&s.salt(1), &s.treasury, &s.token, &s.hot_key)
        .is_err());
    assert!(!s.exists(&s.client.distributor_address(&s.salt(1))));
}
