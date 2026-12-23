//! The factory's own storage: one entry, beside the owner, the deployers
//! and the WASM hash that `factory-core` keeps in the same instance.
use soroban_sdk::{contracttype, Address, Env};

#[contracttype]
pub enum DataKey {
    Platform,
}

pub fn set_platform(e: &Env, platform: &Address) {
    e.storage().instance().set(&DataKey::Platform, platform);
}

/// Set by the constructor and never removed, so this read cannot fail.
pub fn platform(e: &Env) -> Address {
    e.storage().instance().get(&DataKey::Platform).unwrap()
}
