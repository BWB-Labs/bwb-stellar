//! Offer factory: creates an offering's token and its sale in one call.
//! One instance per network. It takes the place of Base's `OfferTokenFactory`
//! and `OfferTokenSaleFactory`, which create one contract each.
//!
//! The two are created together because each needs the other's address at
//! construction: the token mints its whole supply to the sale, and the
//! sale is tied to the token. The factory computes the sale's address
//! first, deploys the token minting to it, deploys the sale there, grants
//! the sale the `sale` role on the allowlist and activates it. If any step
//! fails nothing is created, so the supply never sits at an address with
//! no contract, and the offering is Active when the call returns.
//!
//! Two roles, from `factory-core`: the `owner` (the platform multisig)
//! sets the deployers, the WASM hashes (`token`, `sale`) and the stored
//! values, and replaces the factory's code; a `deployer` (the platform hot
//! key) calls `create_offer` and nothing else.
//!
//! What every offering shares is stored here and not passed by the caller:
//! the allowlist, the payment asset, and the platform address that becomes
//! pauser and upgrader of each token and sale. A deployer chooses only the
//! offering's own values.
//!
//! The factory checks who is calling and nothing else. The token's and
//! the sale's constructors and `activate` check every parameter and the
//! wiring, and their refusal fails the whole call. A refusal by the
//! allowlist or by `activate` reaches the caller with its own code. A
//! refusal by a constructor does not: the host hides a constructor's error
//! from the contract that deployed it, so the caller gets the host's
//! `Error(Context, InvalidAction)` and finds the code in the diagnostic
//! events of the simulation.
//! The factory has no error code of its own; 6600–6699 is kept for it.
//!
//! To grant the `sale` role the factory itself must hold `allocator` on
//! the allowlist, granted once by the allowlist's admin.
#![no_std]

mod children;
mod events;
mod storage;
mod types;

use factory_core::Factory;
use soroban_sdk::{contract, contractimpl, contractmeta, Address, Bytes, BytesN, Env, Symbol, Vec};

pub use crate::types::{FactoryConfig, OfferingMetadata, SaleConfig, WasmHashes};
pub use factory_core::FactoryError;

use crate::children::{
    AllowlistClient, SaleClient, SaleContracts, SalePowerHolders, TokenPowerHolders, SALE_ROLE,
};

// Contract metadata that goes on the compiled file.
contractmeta!(key = "binver", val = env!("CARGO_PKG_VERSION"));

/// Version of the storage layout this code writes and reads. It stays 1
/// until mainnet: testnet layouts change freely before then.
const SCHEMA_VERSION: u32 = 1;

/// The names the two WASM hashes are stored under.
// Also what `sub_salt` appends to the caller's salt, so changing either
// string moves the address of every offering not created yet.
pub const TOKEN: &str = "token";
pub const SALE: &str = "sale";

#[contract]
pub struct OfferFactory;

#[contractimpl]
impl OfferFactory {
    /// Sets the owner, the stored values and the two WASM hashes. No
    /// deployer yet: the owner adds them. Emits `wasm_hash_set` for each
    /// hash, then `configured`.
    pub fn __constructor(e: &Env, owner: Address, config: FactoryConfig, wasm_hashes: WasmHashes) {
        factory_core::init(e, &owner, SCHEMA_VERSION);
        storage::set_config(e, &config);
        factory_core::store_wasm_hash(e, Symbol::new(e, TOKEN), wasm_hashes.token);
        factory_core::store_wasm_hash(e, Symbol::new(e, SALE), wasm_hashes.sale);
        events::Configured {
            owner,
            allowlist: config.allowlist,
            payment_asset: config.payment_asset,
            platform: config.platform,
        }
        .publish(e);
    }

    /// Creates an offering's token and sale, wired and Active, and returns
    /// their addresses. Deployer only (6500).
    ///
    /// `treasury` becomes the token's `admin` and `xfer_admin` and the
    /// sale's `owner`. The stored platform address becomes `pauser` and
    /// `upgrader` of both. The whole `supply` is minted to the sale, and
    /// the token's transfer whitelist starts with the sale alone.
    ///
    /// `salt` fixes both addresses (see `offer_addresses`); the backend
    /// derives it from the offering's id. A salt already used fails, so a
    /// call sent twice cannot create a second token and sale.
    ///
    /// Nothing is checked here: a parameter a constructor refuses fails
    /// the call with a host error, the code in the diagnostic events; a
    /// refusal by the allowlist or by `activate` fails with its own code.
    /// Emits `offer_created` last.
    pub fn create_offer(
        e: &Env,
        salt: BytesN<32>,
        treasury: Address,
        metadata: OfferingMetadata,
        supply: i128,
        config: SaleConfig,
        caller: Address,
    ) -> (Address, Address) {
        factory_core::require_deployer(e, &caller);
        let stored = storage::config(e);
        let token_salt = sub_salt(e, &salt, TOKEN);
        let sale_salt = sub_salt(e, &salt, SALE);
        let sale_address = factory_core::deployed_address(e, &sale_salt);

        let token = factory_core::deploy(
            e,
            TOKEN,
            &token_salt,
            (
                TokenPowerHolders {
                    admin: treasury.clone(),
                    xfer_admin: treasury.clone(),
                    pauser: stored.platform.clone(),
                    upgrader: stored.platform.clone(),
                },
                metadata,
                supply,
                sale_address,
                Vec::<Address>::new(e),
            ),
        );
        let sale = factory_core::deploy(
            e,
            SALE,
            &sale_salt,
            (
                SalePowerHolders {
                    owner: treasury,
                    pauser: stored.platform.clone(),
                    upgrader: stored.platform,
                },
                SaleContracts {
                    token: token.clone(),
                    payment_asset: stored.payment_asset,
                    allowlist: stored.allowlist.clone(),
                },
                config,
            ),
        );
        // The factory is the direct caller of the allowlist, which is all
        // the authorization the grant needs. It can name no other account
        // here than the sale it has just created.
        AllowlistClient::new(e, &stored.allowlist).grant_role(
            &sale,
            &Symbol::new(e, SALE_ROLE),
            &e.current_contract_address(),
        );
        SaleClient::new(e, &sale).activate();

        factory_core::storage::extend_instance_ttl(e);
        events::OfferCreated {
            salt,
            token: token.clone(),
            sale: sale.clone(),
        }
        .publish(e);
        (token, sale)
    }

    /// The token and sale addresses `salt` gives, whether or not they were
    /// created yet.
    pub fn offer_addresses(e: &Env, salt: BytesN<32>) -> (Address, Address) {
        (
            factory_core::deployed_address(e, &sub_salt(e, &salt, TOKEN)),
            factory_core::deployed_address(e, &sub_salt(e, &salt, SALE)),
        )
    }

    /// Changes the allowlist later sales are tied to. Owner only. The
    /// factory needs `allocator` on the new allowlist before the next
    /// creation. Emits `allowlist_set`.
    pub fn set_allowlist(e: &Env, allowlist: Address) {
        factory_core::require_owner(e);
        let mut config = storage::config(e);
        config.allowlist = allowlist.clone();
        storage::set_config(e, &config);
        factory_core::storage::extend_instance_ttl(e);
        events::AllowlistSet { allowlist }.publish(e);
    }

    /// Changes the asset later sales are paid in. Owner only. Emits
    /// `payment_asset_set`.
    pub fn set_payment_asset(e: &Env, payment_asset: Address) {
        factory_core::require_owner(e);
        let mut config = storage::config(e);
        config.payment_asset = payment_asset.clone();
        storage::set_config(e, &config);
        factory_core::storage::extend_instance_ttl(e);
        events::PaymentAssetSet { payment_asset }.publish(e);
    }

    /// Changes the pauser and upgrader of later tokens and sales. Owner
    /// only. Emits `platform_set`.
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
impl Factory for OfferFactory {}

/// The salt of one of the two contracts: sha256 of the caller's salt
/// followed by the contract's name, so the two addresses differ and each
/// follows from the caller's salt alone.
fn sub_salt(e: &Env, salt: &BytesN<32>, name: &str) -> BytesN<32> {
    let mut bytes = Bytes::from_array(e, &salt.to_array());
    bytes.extend_from_slice(name.as_bytes());
    e.crypto().sha256(&bytes).into()
}

mod test;
