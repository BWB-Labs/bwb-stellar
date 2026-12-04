//! The storage every factory shares, all of it in instance storage: the
//! owner, one entry per deployer and one WASM hash per name. A factory
//! keeps its own values under its own keys beside these. A key is encoded
//! by its variant's name alone, so the names here are ones a factory must
//! not reuse, and neither `SchemaVersion`, under which OpenZeppelin keeps
//! the schema version in the same instance.
//!
//! The setters check nobody: they are for this crate, behind
//! `require_owner`.
use soroban_sdk::{contracttype, Address, BytesN, Env, Symbol};

#[contracttype]
pub enum FactoryKey {
    Owner,
    /// Present, and `true`, only while the account may create.
    Deployer(Address),
    WasmHash(Symbol),
}

/// Ledgers in a day, at about 5 seconds per ledger (86,400 / 5). Storage
/// lifetimes are counted in ledgers, so this converts days into that unit.
const DAY_IN_LEDGERS: u32 = 17_280;

/// How far below the network maximum the instance may fall before a call
/// tops it up: the same rule as the other contracts.
const TTL_THRESHOLD_BELOW_MAX: u32 = 30 * DAY_IN_LEDGERS;

pub fn extend_instance_ttl(e: &Env) {
    let max = e.storage().max_ttl();
    e.storage()
        .instance()
        .extend_ttl(max.saturating_sub(TTL_THRESHOLD_BELOW_MAX), max);
}

pub(crate) fn set_owner(e: &Env, owner: &Address) {
    e.storage().instance().set(&FactoryKey::Owner, owner);
}

/// Set by `init` and never removed, so this read cannot fail.
pub fn owner(e: &Env) -> Address {
    e.storage().instance().get(&FactoryKey::Owner).unwrap()
}

pub fn is_deployer(e: &Env, account: &Address) -> bool {
    e.storage()
        .instance()
        .has(&FactoryKey::Deployer(account.clone()))
}

pub(crate) fn set_deployer(e: &Env, account: &Address, allowed: bool) {
    let key = FactoryKey::Deployer(account.clone());
    if allowed {
        e.storage().instance().set(&key, &true);
    } else {
        e.storage().instance().remove(&key);
    }
}

pub fn wasm_hash(e: &Env, name: &Symbol) -> Option<BytesN<32>> {
    e.storage()
        .instance()
        .get(&FactoryKey::WasmHash(name.clone()))
}

pub(crate) fn set_wasm_hash(e: &Env, name: &Symbol, hash: &BytesN<32>) {
    e.storage()
        .instance()
        .set(&FactoryKey::WasmHash(name.clone()), hash);
}
