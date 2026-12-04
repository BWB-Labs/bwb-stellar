//! What every BWB factory shares. A factory is a contract through which
//! the backend creates an offering's contracts; this library gives each
//! one the same two roles, the same stored WASM hashes and the same
//! functions over them, so a factory crate adds only its typed create
//! function and the values it stores for it.
//!
//! Two roles. The `owner` (the platform multisig) is one stored address,
//! fixed at construction: it adds and removes deployers, sets the WASM
//! hashes and replaces the factory's own code. A `deployer` (the platform
//! hot key) may call the create function and nothing else. There is no
//! pauser: removing the deployers stops creation.
//!
//! A WASM hash is stored under a name (`token`, `sale`, `distributor`), so
//! one trait serves a factory that deploys two kinds of contract. Setting
//! a hash changes what later creations deploy. Contracts that already
//! exist keep their code and are upgraded one by one through their own
//! `upgrader`.
//!
//! A factory checks who is calling and leaves every other check to the
//! contract it creates.
//!
//! A factory implements [`Factory`] with an empty
//! `#[contractimpl(contracttrait)]` block, calls [`init`] in its
//! constructor, and builds its create function on [`require_deployer`] and
//! [`deploy`].
#![no_std]

mod errors;
pub mod events;
pub mod storage;

use soroban_sdk::{contracttrait, panic_with_error, Address, BytesN, ConstructorArgs, Env, Symbol};
use stellar_contract_utils::upgradeable;

pub use crate::errors::FactoryError;

/// The functions every factory exposes. All have a default body; a factory
/// overrides none.
#[contracttrait]
pub trait Factory {
    fn owner(e: &Env) -> Address {
        storage::owner(e)
    }

    fn is_deployer(e: &Env, account: Address) -> bool {
        storage::is_deployer(e, &account)
    }

    /// Allows `account` to create through this factory, or stops allowing
    /// it. Owner only. Setting the value an account already has changes
    /// nothing and still emits `deployer_set`.
    fn set_deployer(e: &Env, account: Address, allowed: bool) {
        require_owner(e);
        storage::set_deployer(e, &account, allowed);
        events::DeployerSet { account, allowed }.publish(e);
    }

    /// The hash later creations deploy under `name`; nothing for a name
    /// that was never set.
    fn wasm_hash(e: &Env, name: Symbol) -> Option<BytesN<32>> {
        storage::wasm_hash(e, &name)
    }

    /// Changes what later creations deploy under `name`. Owner only.
    /// `name` must be one the constructor stored a hash under (6502), so
    /// a misspelt name fails instead of adding an entry nothing reads.
    /// The hash is not checked here: one that was never uploaded fails
    /// the next creation. Emits `wasm_hash_set`.
    fn set_wasm_hash(e: &Env, name: Symbol, hash: BytesN<32>) {
        require_owner(e);
        if storage::wasm_hash(e, &name).is_none() {
            panic_with_error!(e, FactoryError::UnknownWasmName);
        }
        storage::set_wasm_hash(e, &name, &hash);
        events::WasmHashSet { name, hash }.publish(e);
    }

    /// Replaces the factory's own code once this call succeeds. Owner
    /// only. The constructor does not run again; storage is kept as is.
    /// Contracts the factory created are not touched.
    fn upgrade(e: &Env, new_wasm_hash: BytesN<32>) {
        require_owner(e);
        events::Upgraded {
            new_wasm_hash: new_wasm_hash.clone(),
            from_schema_version: upgradeable::get_schema_version(e),
        }
        .publish(e);
        upgradeable::upgrade(e, &new_wasm_hash);
    }

    fn schema_version(e: &Env) -> u32 {
        upgradeable::get_schema_version(e)
    }
}

/// For a factory's constructor: stores the owner and the schema version.
/// The factory stores its hashes with [`store_wasm_hash`] and emits its
/// own `configured`.
pub fn init(e: &Env, owner: &Address, schema_version: u32) {
    storage::set_owner(e, owner);
    upgradeable::set_schema_version(e, schema_version);
    storage::extend_instance_ttl(e);
}

/// Requires the stored owner's signature.
// Also tops up the instance's lifetime, so every call that changes the
// factory does.
pub fn require_owner(e: &Env) {
    storage::owner(e).require_auth();
    storage::extend_instance_ttl(e);
}

/// Requires `caller`'s signature and that it is a deployer (6500). The
/// signature comes first, so a wrong account learns the code only after
/// signing, as on the other contracts.
// Also tops up the instance's lifetime, so every creation does.
pub fn require_deployer(e: &Env, caller: &Address) {
    caller.require_auth();
    if !storage::is_deployer(e, caller) {
        panic_with_error!(e, FactoryError::NotDeployer);
    }
    storage::extend_instance_ttl(e);
}

/// For a factory's constructor: stores `hash` under `name` and emits
/// `wasm_hash_set`, with no check of who is calling. It makes `name` one
/// the setter accepts.
pub fn store_wasm_hash(e: &Env, name: &str, hash: BytesN<32>) {
    let name = Symbol::new(e, name);
    storage::set_wasm_hash(e, &name, &hash);
    events::WasmHashSet { name, hash }.publish(e);
}

/// The address a contract deployed by this factory with `salt` has, or
/// will have. Nothing is created.
pub fn deployed_address(e: &Env, salt: &BytesN<32>) -> Address {
    e.deployer()
        .with_current_contract(salt.clone())
        .deployed_address()
}

/// Deploys the code stored under `name` at the address `salt` gives and
/// runs its constructor with `args`. Fails with 6501 when no hash is
/// stored under `name`, and with a host error when `salt` was already
/// used or when the constructor refuses `args`: the host hides a
/// constructor's own code from the deploying contract and leaves it in
/// the diagnostic events.
pub fn deploy<A: ConstructorArgs>(e: &Env, name: &str, salt: &BytesN<32>, args: A) -> Address {
    let Some(hash) = storage::wasm_hash(e, &Symbol::new(e, name)) else {
        panic_with_error!(e, FactoryError::WasmHashNotSet);
    };
    e.deployer()
        .with_current_contract(salt.clone())
        .deploy_v2(hash, args)
}

mod test;
