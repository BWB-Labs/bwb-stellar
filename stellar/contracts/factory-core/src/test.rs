//! The shared functions, driven through a contract that implements the
//! trait and adds nothing. Deploying is tested in each factory, against
//! the real child WASMs.
#![cfg(test)]
extern crate std;

use soroban_sdk::{
    contract, contractimpl,
    testutils::{
        storage::Instance as _, Address as _, Events as _, Ledger as _, MockAuth, MockAuthInvoke,
    },
    Address, BytesN, Env, Event as _, IntoVal, Symbol,
};

use crate::events::{DeployerSet, WasmHashSet};
use crate::{Factory, FactoryError};

#[contract]
struct Bare;

#[contractimpl]
impl Bare {
    pub fn __constructor(e: &Env, owner: Address) {
        crate::init(e, &owner, 1);
        crate::store_wasm_hash(e, Symbol::new(e, "known"), BytesN::from_array(e, &[9; 32]));
    }

    pub fn create(e: &Env, caller: Address) {
        crate::require_deployer(e, &caller);
    }

    pub fn deploy(e: &Env) -> Address {
        crate::deploy(e, "child", &BytesN::from_array(e, &[0; 32]), ())
    }
}

#[contractimpl(contracttrait)]
impl Factory for Bare {}

struct Setup<'a> {
    e: Env,
    id: Address,
    client: BareClient<'a>,
    owner: Address,
    stranger: Address,
}

fn setup<'a>() -> Setup<'a> {
    let e = Env::default();
    let owner = Address::generate(&e);
    let stranger = Address::generate(&e);
    let id = e.register(Bare, (owner.clone(),));
    e.mock_all_auths();
    Setup {
        client: BareClient::new(&e, &id),
        id,
        e,
        owner,
        stranger,
    }
}

fn hash(e: &Env, byte: u8) -> BytesN<32> {
    BytesN::from_array(e, &[byte; 32])
}

#[test]
fn the_constructor_stores_the_owner_and_the_schema_version() {
    let s = setup();
    assert_eq!(s.client.owner(), s.owner);
    assert_eq!(s.client.schema_version(), 1);
}

#[test]
fn the_owner_adds_and_removes_a_deployer() {
    let s = setup();
    assert!(!s.client.is_deployer(&s.stranger));

    s.client.set_deployer(&s.stranger, &true);
    let ev = DeployerSet {
        account: s.stranger.clone(),
        allowed: true,
    };
    assert_eq!(
        s.e.events().all().filter_by_contract(&s.id).events(),
        [ev.to_xdr(&s.e, &s.id)]
    );
    assert!(s.client.is_deployer(&s.stranger));
    s.client.create(&s.stranger);

    s.client.set_deployer(&s.stranger, &false);
    let ev = DeployerSet {
        account: s.stranger.clone(),
        allowed: false,
    };
    assert_eq!(
        s.e.events().all().filter_by_contract(&s.id).events(),
        [ev.to_xdr(&s.e, &s.id)]
    );
    assert!(!s.client.is_deployer(&s.stranger));
    assert_eq!(
        s.client.try_create(&s.stranger),
        Err(Ok(FactoryError::NotDeployer.into()))
    );
}

/// Removing an account that was never a deployer is not an error.
#[test]
fn removing_an_account_that_is_not_a_deployer_changes_nothing() {
    let s = setup();
    s.client.set_deployer(&s.stranger, &false);
    assert!(!s.client.is_deployer(&s.stranger));
}

/// The owner holds no deployer role of its own.
#[test]
fn the_owner_is_not_a_deployer() {
    let s = setup();
    assert_eq!(
        s.client.try_create(&s.owner),
        Err(Ok(FactoryError::NotDeployer.into()))
    );
}

#[test]
fn the_owner_changes_the_hash_under_a_name() {
    let s = setup();
    let name = Symbol::new(&s.e, "known");
    assert_eq!(s.client.wasm_hash(&name), Some(hash(&s.e, 9)));

    s.client.set_wasm_hash(&name, &hash(&s.e, 1));
    let ev = WasmHashSet {
        name: name.clone(),
        hash: hash(&s.e, 1),
    };
    assert_eq!(
        s.e.events().all().filter_by_contract(&s.id).events(),
        [ev.to_xdr(&s.e, &s.id)]
    );
    assert_eq!(s.client.wasm_hash(&name), Some(hash(&s.e, 1)));
}

/// A name the constructor stored nothing under, a misspelling included,
/// is refused and adds no entry.
#[test]
fn a_name_the_factory_does_not_use_is_refused() {
    let s = setup();
    for name in ["Known", "knwn", "child"] {
        let name = Symbol::new(&s.e, name);
        assert_eq!(
            s.client.try_set_wasm_hash(&name, &hash(&s.e, 1)),
            Err(Ok(FactoryError::UnknownWasmName.into()))
        );
        assert_eq!(s.client.wasm_hash(&name), None);
    }
    assert_eq!(
        s.client.wasm_hash(&Symbol::new(&s.e, "known")),
        Some(hash(&s.e, 9))
    );
}

#[test]
fn deploying_under_a_name_with_no_hash_fails() {
    let s = setup();
    assert_eq!(
        s.client.try_deploy(),
        Err(Ok(FactoryError::WasmHashNotSet.into()))
    );
}

/// Each setter, signed by an account that is not the owner: the host
/// refuses it, since the function asks for the owner's signature and
/// nobody else's.
#[test]
fn only_the_owner_may_call_the_setters() {
    let s = setup();
    let name = Symbol::new(&s.e, "known");
    let as_stranger = |fn_name: &'static str, args: soroban_sdk::Vec<soroban_sdk::Val>| {
        s.e.mock_auths(&[MockAuth {
            address: &s.stranger,
            invoke: &MockAuthInvoke {
                contract: &s.id,
                fn_name,
                args,
                sub_invokes: &[],
            },
        }]);
    };

    as_stranger("set_deployer", (s.stranger.clone(), true).into_val(&s.e));
    assert!(s.client.try_set_deployer(&s.stranger, &true).is_err());
    assert!(!s.client.is_deployer(&s.stranger));

    as_stranger(
        "set_wasm_hash",
        (name.clone(), hash(&s.e, 1)).into_val(&s.e),
    );
    assert!(s.client.try_set_wasm_hash(&name, &hash(&s.e, 1)).is_err());
    assert_eq!(s.client.wasm_hash(&name), Some(hash(&s.e, 9)));
    // `upgrade` needs an uploaded WASM to tell a refused signer from a
    // missing hash, so each factory tests it against its fixture
    // (`only_the_owner_swaps_the_code`).
}

/// A deployer must sign: naming a deployer as `caller` is not enough.
#[test]
fn a_deployer_must_sign() {
    let s = setup();
    s.client.set_deployer(&s.stranger, &true);
    s.e.mock_auths(&[]);
    assert!(s.client.try_create(&s.stranger).is_err());
}

/// A state-changing call tops the instance up after a quiet month.
#[test]
fn a_setter_tops_the_instance_up() {
    let s = setup();
    s.e.ledger().with_mut(|l| l.sequence_number += 40 * 17_280);
    let ttl = || {
        s.e.as_contract(&s.id, || s.e.storage().instance().get_ttl())
    };
    let max = s.e.as_contract(&s.id, || s.e.storage().max_ttl());
    assert!(ttl() < max);
    s.client.set_deployer(&s.stranger, &true);
    assert_eq!(ttl(), max);

    s.e.ledger().with_mut(|l| l.sequence_number += 40 * 17_280);
    assert!(ttl() < max);
    s.client
        .set_wasm_hash(&Symbol::new(&s.e, "known"), &hash(&s.e, 1));
    assert_eq!(ttl(), max);
}
