//! Events specific to `offer-distributor-factory`; `deployer_set`,
//! `wasm_hash_set` and `upgraded` come from `factory-core`. Each name is
//! the struct name in snake case; `#[topic]` fields become topics, the rest
//! a map in the data, which the SDK encodes with its keys in sorted name
//! order.
use soroban_sdk::{contractevent, Address, BytesN};

/// The factory's owner and stored value, once, at construction, after the
/// hash's `wasm_hash_set`.
#[contractevent]
pub struct Configured {
    pub owner: Address,
    pub platform: Address,
}

/// The pauser and upgrader of later distributors changed.
#[contractevent]
pub struct PlatformSet {
    pub platform: Address,
}

/// One distributor was created. Emitted after the distributor's own
/// `configured`, which carries its powers. `salt` is what the caller
/// passed.
#[contractevent]
pub struct Created {
    #[topic]
    pub salt: BytesN<32>,
    pub distributor: Address,
}
