//! Tests drive the factory through its generated client, as the backend
//! would. The token and the sale are the real ones, deployed by the factory
//! from the WASMs `scripts/test.sh` builds, beside the real allowlist and a
//! Stellar Asset Contract standing in for USDC. Modules follow the D2
//! vocabulary so the evidence index can cite them directly.
#![cfg(test)]
extern crate std;

#[cfg(fixture_missing)]
#[test]
fn the_wasms_are_built() {
    panic!(
        "the WASMs these tests deploy are not built: run scripts/test.sh, which builds \
         offer-token, offer-sale and offer-factory-upgrade-fixture with the Stellar CLI \
         and then runs cargo test"
    );
}

#[cfg(not(fixture_missing))]
mod authorization;
#[cfg(not(fixture_missing))]
mod config;
#[cfg(not(fixture_missing))]
mod create;
#[cfg(not(fixture_missing))]
mod failure;
#[cfg(not(fixture_missing))]
mod fuzz;
#[cfg(not(fixture_missing))]
mod upgrade;

#[cfg(not(fixture_missing))]
pub use with_wasm::*;

#[cfg(not(fixture_missing))]
mod with_wasm {
    use offer_allowlist::{AllocationEntry, OfferAllowlist, OfferAllowlistClient};
    use soroban_sdk::{
        testutils::{Address as _, Events as _, Ledger as _},
        token::{StellarAssetClient, TokenClient},
        vec, xdr, Address, BytesN, Env, InvokeError, String, Symbol,
    };

    use crate::{
        FactoryConfig, OfferFactory, OfferFactoryClient, OfferingMetadata, SaleConfig, WasmHashes,
    };

    pub mod token {
        soroban_sdk::contractimport!(file = "../../target/fixtures/offer_token.wasm");
    }

    pub mod sale {
        soroban_sdk::contractimport!(file = "../../target/fixtures/offer_sale.wasm");
    }

    /// Tokens for sale.
    pub const SUPPLY: i128 = 1_000;
    /// 10 USDC per token, in stroops.
    pub const PRICE: i128 = 10_0000000;
    pub const COOLING_OFF: u64 = 5 * 86_400;
    pub const MIN_PERCENT: u32 = 75;
    /// 2026-10-15 00:00 UTC.
    pub const T0: u64 = 1_792_108_800;

    /// One deployed factory beside the allowlist and a SAC as the payment
    /// asset, with the hot key already a deployer and the factory already
    /// an allocator: the state after the one-time setup. Auths are mocked;
    /// authorization tests replace the mocks per call.
    pub struct Setup<'a> {
        pub e: Env,
        pub id: Address,
        pub client: OfferFactoryClient<'a>,
        pub allowlist: OfferAllowlistClient<'a>,
        pub usdc: TokenClient<'a>,
        pub usdc_admin: StellarAssetClient<'a>,
        pub token_hash: BytesN<32>,
        pub sale_hash: BytesN<32>,
        /// The platform multisig: the factory's owner, the allowlist's
        /// admin.
        pub owner: Address,
        /// The pauser and upgrader of what the factory creates. A
        /// different account from the owner, so a test can tell them apart.
        pub platform: Address,
        /// The platform hot key: a deployer here, an allocator on the
        /// allowlist.
        pub hot_key: Address,
        /// The issuer's treasury of the offering in `create`.
        pub treasury: Address,
        pub stranger: Address,
        pub alice: Address,
    }

    /// The factory with the hot key as deployer, but no `allocator` role on
    /// the allowlist yet.
    pub fn setup_without_allocator<'a>() -> Setup<'a> {
        setup_without_allocator_in(Env::default())
    }

    /// `setup_without_allocator()` in a given environment, e.g. one that
    /// writes no test snapshot.
    pub fn setup_without_allocator_in<'a>(e: Env) -> Setup<'a> {
        e.mock_all_auths();
        e.ledger().set_timestamp(T0);
        let owner = Address::generate(&e);
        let platform = Address::generate(&e);
        let hot_key = Address::generate(&e);
        let treasury = Address::generate(&e);
        let stranger = Address::generate(&e);
        let alice = Address::generate(&e);

        let usdc_id = e
            .register_stellar_asset_contract_v2(Address::generate(&e))
            .address();
        let allowlist_id = e.register(OfferAllowlist, (owner.clone(), vec![&e, hot_key.clone()]));
        let token_hash = e.deployer().upload_contract_wasm(token::WASM);
        let sale_hash = e.deployer().upload_contract_wasm(sale::WASM);
        let id = e.register(
            OfferFactory,
            (
                owner.clone(),
                FactoryConfig {
                    allowlist: allowlist_id.clone(),
                    payment_asset: usdc_id.clone(),
                    platform: platform.clone(),
                },
                WasmHashes {
                    token: token_hash.clone(),
                    sale: sale_hash.clone(),
                },
            ),
        );
        let client = OfferFactoryClient::new(&e, &id);
        client.set_deployer(&hot_key, &true);
        Setup {
            client,
            allowlist: OfferAllowlistClient::new(&e, &allowlist_id),
            usdc: TokenClient::new(&e, &usdc_id),
            usdc_admin: StellarAssetClient::new(&e, &usdc_id),
            token_hash,
            sale_hash,
            id,
            e,
            owner,
            platform,
            hot_key,
            treasury,
            stranger,
            alice,
        }
    }

    pub fn setup<'a>() -> Setup<'a> {
        setup_in(Env::default())
    }

    /// `setup()` in a given environment, e.g. one that writes no test
    /// snapshot.
    pub fn setup_in<'a>(e: Env) -> Setup<'a> {
        let s = setup_without_allocator_in(e);
        s.allowlist.grant_role(
            &s.id,
            &Symbol::new(&s.e, offer_allowlist::ALLOCATOR),
            &s.owner,
        );
        s
    }

    pub fn metadata(e: &Env) -> OfferingMetadata {
        OfferingMetadata {
            name: String::from_str(e, "Edificio Aurora"),
            symbol: String::from_str(e, "AUR"),
            offer_uri: String::from_str(e, "ipfs://offering-v1"),
        }
    }

    pub fn sale_config() -> SaleConfig {
        SaleConfig {
            price: PRICE,
            cooling_off_secs: COOLING_OFF,
            min_success_percent: MIN_PERCENT,
        }
    }

    pub type TryResult<T> =
        Result<Result<T, soroban_sdk::Error>, Result<soroban_sdk::Error, InvokeError>>;

    impl<'a> Setup<'a> {
        pub fn salt(&self, byte: u8) -> BytesN<32> {
            BytesN::from_array(&self.e, &[byte; 32])
        }

        /// The hot key creates the standard offering under `salt`.
        pub fn create(&self, salt: &BytesN<32>) -> (Address, Address) {
            self.client.create_offer(
                salt,
                &self.treasury,
                &metadata(&self.e),
                &SUPPLY,
                &sale_config(),
                &self.hot_key,
            )
        }

        pub fn try_create(&self, salt: &BytesN<32>) -> TryResult<(Address, Address)> {
            self.client.try_create_offer(
                salt,
                &self.treasury,
                &metadata(&self.e),
                &SUPPLY,
                &sale_config(),
                &self.hot_key,
            )
        }

        pub fn token(&self, id: &Address) -> token::Client<'a> {
            token::Client::new(&self.e, id)
        }

        pub fn sale(&self, id: &Address) -> sale::Client<'a> {
            sale::Client::new(&self.e, id)
        }

        /// Whether a contract exists at `id`.
        pub fn exists(&self, id: &Address) -> bool {
            self.sale(id).try_schema_version().is_ok()
        }

        /// Writes an enabled allocation of `max` for `investor` as the hot
        /// key.
        pub fn allow(&self, investor: &Address, max: i128) {
            self.allowlist.set_allocations(
                &vec![
                    &self.e,
                    AllocationEntry {
                        investor: investor.clone(),
                        max,
                        enabled: true,
                    },
                ],
                &self.hot_key,
            );
        }
    }

    /// The events `id` emitted in the last invocation.
    pub fn emitted(e: &Env, id: &Address) -> super::std::vec::Vec<xdr::ContractEvent> {
        e.events().all().filter_by_contract(id).events().to_vec()
    }

    /// What the host gives the factory, and so the caller, when a
    /// constructor it ran refuses: a host error with no contract code. The
    /// host hides a constructor's own error from the contract that deployed
    /// it; the code is in the transaction's diagnostic events only.
    pub fn constructor_failed() -> soroban_sdk::Error {
        soroban_sdk::Error::from_type_and_code(
            xdr::ScErrorType::Context,
            xdr::ScErrorCode::InvalidAction,
        )
    }

    /// The contract error a failed call carries.
    pub fn code(n: u32) -> soroban_sdk::Error {
        soroban_sdk::Error::from_contract_error(n)
    }

    /// Unwraps the error side of a `try_` call into the host error it
    /// carried.
    pub fn err<T, C: core::fmt::Debug>(
        r: Result<Result<T, C>, Result<soroban_sdk::Error, InvokeError>>,
    ) -> soroban_sdk::Error {
        match r {
            Err(Ok(e)) => e,
            Err(Err(InvokeError::Contract(n))) => soroban_sdk::Error::from_contract_error(n),
            Err(Err(InvokeError::Abort)) => panic!("call aborted without an error code"),
            Ok(_) => panic!("call succeeded but was expected to fail"),
        }
    }
}
