//! The factory's own storage: one entry, beside the owner, the deployers
//! and the WASM hashes that `factory-core` keeps in the same instance.
use soroban_sdk::{contracttype, Env};

use crate::types::FactoryConfig;

#[contracttype]
pub enum DataKey {
    Config,
}

pub fn set_config(e: &Env, config: &FactoryConfig) {
    e.storage().instance().set(&DataKey::Config, config);
}

/// Set by the constructor and never removed, so this read cannot fail.
pub fn config(e: &Env) -> FactoryConfig {
    e.storage().instance().get(&DataKey::Config).unwrap()
}
