//! Events every factory emits. Each name is the struct name in snake case;
//! `#[topic]` fields become topics, the rest a map in the data, which the
//! SDK encodes with its keys in sorted name order.
use soroban_sdk::{contractevent, Address, BytesN, Symbol};

/// An account was allowed to create through this factory, or stopped
/// being allowed.
#[contractevent]
pub struct DeployerSet {
    #[topic]
    pub account: Address,
    pub allowed: bool,
}

/// The code future creations deploy under `name` changed. Contracts that
/// already exist keep theirs.
#[contractevent]
pub struct WasmHashSet {
    #[topic]
    pub name: Symbol,
    pub hash: BytesN<32>,
}

/// Emitted by the old code just before it is replaced.
#[contractevent]
pub struct Upgraded {
    pub new_wasm_hash: BytesN<32>,
    pub from_schema_version: u32,
}
