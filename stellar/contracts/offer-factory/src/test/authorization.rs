//! Who may create, and who may change what the factory stores.
use soroban_sdk::{
    testutils::{Address as _, MockAuth, MockAuthInvoke},
    Address, IntoVal, Val, Vec,
};

use super::{err, metadata, sale_config, setup, SUPPLY};
use crate::FactoryError;

#[test]
fn an_account_that_is_not_a_deployer_cannot_create() {
    let s = setup();
    for caller in [&s.stranger, &s.owner, &s.platform, &s.treasury] {
        let r = s.client.try_create_offer(
            &s.salt(1),
            &s.treasury,
            &metadata(&s.e),
            &SUPPLY,
            &sale_config(),
            caller,
        );
        assert_eq!(err(r), FactoryError::NotDeployer.into());
    }
    let (token, sale) = s.client.offer_addresses(&s.salt(1));
    assert!(!s.exists(&token));
    assert!(!s.exists(&sale));
}

#[test]
fn a_removed_deployer_cannot_create() {
    let s = setup();
    s.create(&s.salt(1));
    s.client.set_deployer(&s.hot_key, &false);
    assert_eq!(
        err(s.try_create(&s.salt(2))),
        FactoryError::NotDeployer.into()
    );
}

/// Naming a deployer as `caller` is not enough: it has to sign.
#[test]
fn a_deployer_must_sign_the_creation() {
    let s = setup();
    s.e.mock_auths(&[]);
    assert!(s.try_create(&s.salt(1)).is_err());
    let (token, _) = s.client.offer_addresses(&s.salt(1));
    assert!(!s.exists(&token));
}

/// One signature by the deployer over `create_offer` is all the call
/// needs: the grant on the allowlist is authorized by the factory being
/// its direct caller.
#[test]
fn the_deployers_signature_alone_covers_the_whole_creation() {
    let s = setup();
    let salt = s.salt(1);
    let args: Vec<Val> = (
        salt.clone(),
        s.treasury.clone(),
        metadata(&s.e),
        SUPPLY,
        sale_config(),
        s.hot_key.clone(),
    )
        .into_val(&s.e);
    s.e.mock_auths(&[MockAuth {
        address: &s.hot_key,
        invoke: &MockAuthInvoke {
            contract: &s.id,
            fn_name: "create_offer",
            args,
            sub_invokes: &[],
        },
    }]);
    let (token, sale) = s.create(&salt);
    assert!(s.exists(&token));
    assert!(s.exists(&sale));
}

/// Each setter, signed by an account that is not the owner. A deployer is
/// among them: it creates and changes nothing.
#[test]
fn only_the_owner_changes_the_stored_values() {
    let s = setup();
    let other = Address::generate(&s.e);
    let before = s.client.config();
    for caller in [&s.hot_key, &s.stranger, &s.platform] {
        for fn_name in ["set_allowlist", "set_payment_asset", "set_platform"] {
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
                "set_allowlist" => s.client.try_set_allowlist(&other).is_err(),
                "set_payment_asset" => s.client.try_set_payment_asset(&other).is_err(),
                _ => s.client.try_set_platform(&other).is_err(),
            };
            assert!(failed, "{fn_name} went through");
        }
    }
    assert_eq!(s.client.config(), before);
}
