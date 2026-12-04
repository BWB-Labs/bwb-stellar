//! Offer holdings distributor factory: creates an
//! `offer-holdings-distributor`, the contract that pays an offering's
//! returns to whoever holds its quotas. One instance per network. Soroban
//! port of Base's `TokenDistributorByHoldingsFactory`.
//!
//! Two roles, from `factory-core`: the `owner` (the platform multisig)
//! sets the deployers, the WASM hash (`distributor`) and the stored
//! values, and replaces the factory's code; a `deployer` (the platform hot
//! key) calls `create` and nothing else.
//!
//! What every distributor shares is stored here and not passed by the
//! caller: the payment asset, and the platform address that becomes pauser
//! and upgrader of each distributor. A deployer chooses only the
//! distributor's owner and the offering's token.
//!
//! The factory checks who is calling and nothing else: it does not check
//! that `token` is an offer token, as the distributor's constructor does
//! not either. It has no error code of its own; 6800–6899 is kept for it.
#![no_std]

mod events;
mod storage;

use factory_core::Factory;
use soroban_sdk::{
    contract, contractimpl, contractmeta, contracttype, Address, BytesN, Env, Symbol,
};

pub use factory_core::FactoryError;

// Contract metadata that goes on the compiled file.
contractmeta!(key = "binver", val = env!("CARGO_PKG_VERSION"));

/// Version of the storage layout this code writes and reads. It stays 1
/// until mainnet: testnet layouts change freely before then.
const SCHEMA_VERSION: u32 = 1;

/// The name the WASM hash is stored under.
pub const DISTRIBUTOR: &str = "distributor";

/// What every distributor created here shares. Set at construction; the
/// owner changes each value with its own setter, and a change reaches only
/// distributors created after it.
#[contracttype]
#[derive(Clone, PartialEq, Eq, Debug)]
pub struct FactoryConfig {
    /// The asset deposits come in and claims are paid in (USDC in
    /// production).
    pub payment_asset: Address,
    /// The platform multisig: `pauser` and `upgrader` of every distributor
    /// created here.
    pub platform: Address,
}

/// `offer-holdings-distributor`'s `PowerHolders` and `Contracts`, its two
/// constructor arguments. A `#[contracttype]` struct is encoded as a map
/// keyed by field name, so each must match the real one field by field;
/// the tests deploy the real WASM, and a field that drifts fails every
/// creation.
#[contracttype]
struct DistributorPowerHolders {
    owner: Address,
    pauser: Address,
    upgrader: Address,
}

#[contracttype]
struct DistributorContracts {
    token: Address,
    payment_asset: Address,
}

#[contract]
pub struct OfferHoldingsDistributorFactory;

#[contractimpl]
impl OfferHoldingsDistributorFactory {
    /// Sets the owner, the stored values and the WASM hash. No deployer
    /// yet: the owner adds them. Emits `wasm_hash_set`, then `configured`.
    pub fn __constructor(e: &Env, owner: Address, config: FactoryConfig, wasm_hash: BytesN<32>) {
        factory_core::init(e, &owner, SCHEMA_VERSION);
        storage::set_config(e, &config);
        factory_core::store_wasm_hash(e, Symbol::new(e, DISTRIBUTOR), wasm_hash);
        events::Configured {
            owner,
            payment_asset: config.payment_asset,
            platform: config.platform,
        }
        .publish(e);
    }

    /// Creates a distributor for the quota token `token`, owned by `owner`
    /// (the issuer's treasury), paying in the stored payment asset, with
    /// the stored platform address as its pauser and upgrader, and returns
    /// its address. Deployer only (6500).
    ///
    /// `salt` fixes the address (see `distributor_address`); the backend
    /// derives it from the offering's id. A salt already used fails, so a
    /// call sent twice cannot create a second distributor. Emits
    /// `created`.
    pub fn create(
        e: &Env,
        salt: BytesN<32>,
        owner: Address,
        token: Address,
        caller: Address,
    ) -> Address {
        factory_core::require_deployer(e, &caller);
        let config = storage::config(e);
        let distributor = factory_core::deploy(
            e,
            DISTRIBUTOR,
            &salt,
            (
                DistributorPowerHolders {
                    owner,
                    pauser: config.platform.clone(),
                    upgrader: config.platform,
                },
                DistributorContracts {
                    token,
                    payment_asset: config.payment_asset,
                },
            ),
        );
        factory_core::storage::extend_instance_ttl(e);
        events::Created {
            salt,
            distributor: distributor.clone(),
        }
        .publish(e);
        distributor
    }

    /// The address `salt` gives, whether or not the distributor was
    /// created yet.
    pub fn distributor_address(e: &Env, salt: BytesN<32>) -> Address {
        factory_core::deployed_address(e, &salt)
    }

    /// Changes the asset later distributors pay in. Owner only. Emits
    /// `payment_asset_set`.
    pub fn set_payment_asset(e: &Env, payment_asset: Address) {
        factory_core::require_owner(e);
        let mut config = storage::config(e);
        config.payment_asset = payment_asset.clone();
        storage::set_config(e, &config);
        factory_core::storage::extend_instance_ttl(e);
        events::PaymentAssetSet { payment_asset }.publish(e);
    }

    /// Changes the pauser and upgrader of later distributors. Owner only.
    /// Emits `platform_set`.
    pub fn set_platform(e: &Env, platform: Address) {
        factory_core::require_owner(e);
        let mut config = storage::config(e);
        config.platform = platform.clone();
        storage::set_config(e, &config);
        factory_core::storage::extend_instance_ttl(e);
        events::PlatformSet { platform }.publish(e);
    }

    pub fn config(e: &Env) -> FactoryConfig {
        storage::config(e)
    }
}

#[contractimpl(contracttrait)]
impl Factory for OfferHoldingsDistributorFactory {}

mod test;
