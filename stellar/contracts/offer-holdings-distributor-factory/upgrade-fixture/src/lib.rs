//! TEST FIXTURE, never deployed. A second binary for
//! `offer-holdings-distributor-factory`'s upgrade test: it declares the v1 storage
//! layout by hand, `factory-core`'s part included, exposes reads over it
//! and adds `v2_marker`, so the test can prove the new code runs on the old
//! state. If an entry read here changes in v1
//! without this file following, the upgrade test fails, which is the
//! point. An entry v1 adds and this file does not read is not covered.
#![no_std]

use soroban_sdk::{contract, contractimpl, contracttype, Address, BytesN, Env, Symbol};
use stellar_contract_utils::upgradeable;

/// Must match `factory-core`'s `FactoryKey` variant by variant.
#[contracttype]
pub enum FactoryKey {
    Owner,
    Deployer(Address),
    WasmHash(Symbol),
}

/// Must match `offer-holdings-distributor-factory`'s `DataKey` variant by variant.
#[contracttype]
pub enum DataKey {
    Config,
}

/// Must match `offer-holdings-distributor-factory`'s type field by field.
#[contracttype]
pub struct FactoryConfig {
    pub payment_asset: Address,
    pub platform: Address,
}

#[contract]
pub struct OfferHoldingsDistributorFactoryV2Fixture;

#[contractimpl]
impl OfferHoldingsDistributorFactoryV2Fixture {
    pub fn v2_marker() -> u32 {
        2
    }

    /// The upgraded code must itself stay upgradeable, gated by the same
    /// stored owner, or one bad release would freeze the factory.
    pub fn upgrade(e: &Env, new_wasm_hash: BytesN<32>) {
        Self::owner(e).require_auth();
        upgradeable::upgrade(e, &new_wasm_hash);
    }

    pub fn owner(e: &Env) -> Address {
        e.storage().instance().get(&FactoryKey::Owner).unwrap()
    }

    pub fn is_deployer(e: &Env, account: Address) -> bool {
        e.storage().instance().has(&FactoryKey::Deployer(account))
    }

    pub fn wasm_hash(e: &Env, name: Symbol) -> Option<BytesN<32>> {
        e.storage().instance().get(&FactoryKey::WasmHash(name))
    }

    pub fn config(e: &Env) -> FactoryConfig {
        e.storage().instance().get(&DataKey::Config).unwrap()
    }

    pub fn schema_version(e: &Env) -> u32 {
        upgradeable::get_schema_version(e)
    }
}
