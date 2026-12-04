//! Offer distributor factory: creates an `offer-distributor`, the contract
//! that pays a list of recipients in one call. One instance per network.
//! Soroban port of Base's `TokenDistributorFactory`.
//!
//! Two roles, from `factory-core`: the `owner` (the platform multisig)
//! sets the deployers, the WASM hash (`distributor`) and the stored
//! platform address, and replaces the factory's code; a `deployer` (the
//! platform hot key) calls `create` and nothing else.
//!
//! The platform address that becomes pauser and upgrader of each
//! distributor is stored here and not passed by the caller. A deployer
//! chooses only the distributor's owner.
//!
//! The factory checks who is calling and nothing else. It has no error
//! code of its own; 6700–6799 is kept for it.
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

/// `offer-distributor`'s `PowerHolders`, its one constructor argument. A
/// `#[contracttype]` struct is encoded as a map keyed by field name, so
/// this must match the real one field by field; the tests deploy the real
/// WASM, and a field that drifts fails every creation.
#[contracttype]
struct DistributorPowerHolders {
    owner: Address,
    pauser: Address,
    upgrader: Address,
}

#[contract]
pub struct OfferDistributorFactory;

#[contractimpl]
impl OfferDistributorFactory {
    /// Sets the owner, the platform address and the WASM hash. No deployer
    /// yet: the owner adds them. Emits `wasm_hash_set`, then `configured`.
    pub fn __constructor(e: &Env, owner: Address, platform: Address, wasm_hash: BytesN<32>) {
        factory_core::init(e, &owner, SCHEMA_VERSION);
        storage::set_platform(e, &platform);
        factory_core::store_wasm_hash(e, Symbol::new(e, DISTRIBUTOR), wasm_hash);
        events::Configured { owner, platform }.publish(e);
    }

    /// Creates a distributor owned by `owner`, with the stored platform
    /// address as its pauser and upgrader, and returns its address.
    /// Deployer only (6500).
    ///
    /// `salt` fixes the address (see `distributor_address`); the backend
    /// derives it from the offering's id. A salt already used fails, so a
    /// call sent twice cannot create a second distributor. Emits
    /// `created`.
    pub fn create(e: &Env, salt: BytesN<32>, owner: Address, caller: Address) -> Address {
        factory_core::require_deployer(e, &caller);
        let platform = storage::platform(e);
        let distributor = factory_core::deploy(
            e,
            DISTRIBUTOR,
            &salt,
            (DistributorPowerHolders {
                owner,
                pauser: platform.clone(),
                upgrader: platform,
            },),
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

    /// Changes the pauser and upgrader of later distributors. Owner only.
    /// Emits `platform_set`.
    pub fn set_platform(e: &Env, platform: Address) {
        factory_core::require_owner(e);
        storage::set_platform(e, &platform);
        factory_core::storage::extend_instance_ttl(e);
        events::PlatformSet { platform }.publish(e);
    }

    pub fn platform(e: &Env) -> Address {
        storage::platform(e)
    }
}

#[contractimpl(contracttrait)]
impl Factory for OfferDistributorFactory {}

mod test;
