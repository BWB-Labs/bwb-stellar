//! Events specific to `offer-factory`; `deployer_set`, `wasm_hash_set` and
//! `upgraded` come from `factory-core`. Each name is the struct name in
//! snake case; `#[topic]` fields become topics, the rest a map in the data,
//! which the SDK encodes with its keys in sorted name order.
use soroban_sdk::{contractevent, Address, BytesN};

/// The factory's owner and stored values, once, at construction, after one
/// `wasm_hash_set` per hash.
#[contractevent]
pub struct Configured {
    pub owner: Address,
    pub allowlist: Address,
    pub payment_asset: Address,
    pub platform: Address,
}

/// The allowlist later sales are tied to changed.
#[contractevent]
pub struct AllowlistSet {
    pub allowlist: Address,
}

/// The asset later sales are paid in changed.
#[contractevent]
pub struct PaymentAssetSet {
    pub payment_asset: Address,
}

/// The pauser and upgrader of later tokens and sales changed.
#[contractevent]
pub struct PlatformSet {
    pub platform: Address,
}

/// One offering was created: its token and its sale, already wired and
/// Active. Emitted last, after the token's `initialized`, the sale's
/// `configured`, the allowlist's role grant and the sale's activation,
/// which carry every parameter. `salt` is what the caller passed.
#[contractevent]
pub struct OfferCreated {
    #[topic]
    pub salt: BytesN<32>,
    pub token: Address,
    pub sale: Address,
}
