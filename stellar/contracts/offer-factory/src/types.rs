//! The factory's stored and passed values. Each is a `#[contracttype]`, so
//! the CLI takes it as one named JSON value and fields can't be swapped by
//! position.
use soroban_sdk::{contracttype, Address, BytesN, String};

/// What every offering created here shares. Set at construction; the
/// owner changes each value with its own setter, and a change reaches only
/// offerings created after it.
#[contracttype]
#[derive(Clone, PartialEq, Eq, Debug)]
pub struct FactoryConfig {
    /// The global `offer-allowlist`. The factory must hold `allocator` on
    /// it to grant each new sale the `sale` role.
    pub allowlist: Address,
    /// The SEP-41 asset investors pay with (USDC in production).
    pub payment_asset: Address,
    /// The platform multisig: `pauser` and `upgrader` of every token and
    /// sale created here.
    pub platform: Address,
}

/// The two codes the factory deploys, for the constructor. Afterwards they
/// are read and set by name: `token` and `sale`.
#[contracttype]
#[derive(Clone, PartialEq, Eq, Debug)]
pub struct WasmHashes {
    pub token: BytesN<32>,
    pub sale: BytesN<32>,
}

/// The token's metadata, as `offer-token` takes it. The token checks it;
/// the factory does not.
#[contracttype]
#[derive(Clone, PartialEq, Eq, Debug)]
pub struct OfferingMetadata {
    /// Token name (SEP-41 `name`).
    pub name: String,
    /// Token symbol (SEP-41 `symbol`).
    pub symbol: String,
    /// URI of the offering's documents, at most 256 bytes.
    pub offer_uri: String,
}

/// The offering's terms, as `offer-sale` takes them. The sale checks the
/// bounds below; the factory does not.
#[contracttype]
#[derive(Clone, PartialEq, Eq, Debug)]
pub struct SaleConfig {
    /// Base units of the payment asset per token. Positive.
    pub price: i128,
    /// Seconds an investor may undo a purchase for, counted from it.
    /// Between one day and one year.
    pub cooling_off_secs: u64,
    /// Share of the supply that must be sold for the offering to succeed.
    /// Between 10 and 100.
    pub min_success_percent: u32,
}
