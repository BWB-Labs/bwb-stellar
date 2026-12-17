//! The code swap keeps every piece of state. The target is the v2 fixture
//! crate, a different binary that reads the v1 layout, built by
//! `scripts/test.sh` before the tests run.
use soroban_sdk::{
    testutils::{Events as _, MockAuth, MockAuthInvoke},
    BytesN, Event as _, IntoVal, Symbol,
};

use super::{setup, SUPPLY};
use crate::{SALE, TOKEN};
use factory_core::events::Upgraded;

mod v2 {
    soroban_sdk::contractimport!(file = "../../target/fixtures/offer_factory_upgrade_fixture.wasm");
}

#[test]
fn storage_survives_the_code_swap() {
    let s = setup();
    let (token, sale) = s.create(&s.salt(1));

    let hash = s.e.deployer().upload_contract_wasm(v2::WASM);
    s.client.upgrade(&hash);
    let ev = Upgraded {
        new_wasm_hash: hash.clone(),
        from_schema_version: 1,
    };
    assert_eq!(
        s.e.events().all().filter_by_contract(&s.id).events(),
        [ev.to_xdr(&s.e, &s.id)]
    );

    let v2 = v2::Client::new(&s.e, &s.id);
    assert_eq!(v2.v2_marker(), 2);
    assert_eq!(v2.owner(), s.owner);
    assert!(v2.is_deployer(&s.hot_key));
    assert!(!v2.is_deployer(&s.stranger));
    assert_eq!(
        v2.wasm_hash(&Symbol::new(&s.e, TOKEN)),
        Some(s.token_hash.clone())
    );
    assert_eq!(
        v2.wasm_hash(&Symbol::new(&s.e, SALE)),
        Some(s.sale_hash.clone())
    );
    let config = v2.config();
    assert_eq!(config.allowlist, s.allowlist.address);
    assert_eq!(config.payment_asset, s.usdc.address);
    assert_eq!(config.platform, s.platform);
    assert_eq!(v2.schema_version(), 1);
    // What the factory created does not depend on the factory's code.
    assert_eq!(s.token(&token).balance(&sale), SUPPLY);
}

/// The fixture's own `upgrade` asks for the same stored owner, and it
/// does swap the code: after it, the fixture's marker is gone.
#[test]
fn the_upgraded_code_can_still_upgrade() {
    let s = setup();
    let hash = s.e.deployer().upload_contract_wasm(v2::WASM);
    s.client.upgrade(&hash);
    let v2 = v2::Client::new(&s.e, &s.id);
    let next = s.e.deployer().upload_contract_wasm(super::token::WASM);

    s.e.mock_auths(&[MockAuth {
        address: &s.hot_key,
        invoke: &MockAuthInvoke {
            contract: &s.id,
            fn_name: "upgrade",
            args: (next.clone(),).into_val(&s.e),
            sub_invokes: &[],
        },
    }]);
    assert!(v2.try_upgrade(&next).is_err());
    assert_eq!(v2.v2_marker(), 2);

    s.e.mock_all_auths();
    v2.upgrade(&next);
    assert!(v2.try_v2_marker().is_err());
}

#[test]
#[should_panic(expected = "Error(Storage, MissingValue)")]
fn upgrading_to_a_hash_that_was_never_uploaded_fails() {
    let s = setup();
    s.client.upgrade(&BytesN::from_array(&s.e, &[7; 32]));
}

/// A deployer, the platform address and a stranger each sign an upgrade:
/// none goes through, and the old code keeps running.
#[test]
fn only_the_owner_swaps_the_code() {
    let s = setup();
    let hash = s.e.deployer().upload_contract_wasm(v2::WASM);
    for caller in [&s.hot_key, &s.platform, &s.stranger] {
        s.e.mock_auths(&[MockAuth {
            address: caller,
            invoke: &MockAuthInvoke {
                contract: &s.id,
                fn_name: "upgrade",
                args: (hash.clone(),).into_val(&s.e),
                sub_invokes: &[],
            },
        }]);
        assert!(s.client.try_upgrade(&hash).is_err());
    }
    assert!(v2::Client::new(&s.e, &s.id).try_v2_marker().is_err());
}
