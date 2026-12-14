//! The platform as it stands after the one-time setup: the allowlist, a
//! Stellar Asset Contract standing in for USDC, and the three factories
//! with the hot key as deployer and the offer factory as allocator. Each
//! scenario starts from there and creates everything else through the
//! factories. Auths are mocked.
#![cfg(test)]
extern crate std;

#[cfg(fixture_missing)]
#[test]
fn the_wasms_are_built() {
    panic!(
        "the WASMs these tests deploy are not built: run scripts/test.sh, which builds \
         offer-token, offer-sale, offer-distributor and offer-holdings-distributor with \
         the Stellar CLI and then runs cargo test"
    );
}

#[cfg(not(fixture_missing))]
mod below_minimum;
#[cfg(not(fixture_missing))]
mod failure;
#[cfg(not(fixture_missing))]
mod success;

#[cfg(not(fixture_missing))]
pub use with_wasm::*;

#[cfg(not(fixture_missing))]
mod with_wasm {
    use offer_allowlist::{AllocationEntry, OfferAllowlist, OfferAllowlistClient};
    use offer_distributor_factory::{OfferDistributorFactory, OfferDistributorFactoryClient};
    use offer_factory::{
        FactoryConfig, OfferFactory, OfferFactoryClient, OfferingMetadata, SaleConfig, WasmHashes,
    };
    use offer_holdings_distributor_factory::{
        OfferHoldingsDistributorFactory, OfferHoldingsDistributorFactoryClient,
    };
    use soroban_sdk::{
        testutils::{Address as _, Ledger as _},
        token::{StellarAssetClient, TokenClient},
        vec, Address, BytesN, Env, InvokeError, String, Symbol,
    };

    pub mod token {
        soroban_sdk::contractimport!(file = "../../target/fixtures/offer_token.wasm");
    }

    pub mod sale {
        soroban_sdk::contractimport!(file = "../../target/fixtures/offer_sale.wasm");
    }

    pub mod distributor {
        soroban_sdk::contractimport!(file = "../../target/fixtures/offer_distributor.wasm");
    }

    pub mod holdings {
        soroban_sdk::contractimport!(
            file = "../../target/fixtures/offer_holdings_distributor.wasm"
        );
    }

    /// Tokens for sale.
    pub const SUPPLY: i128 = 1_000;
    /// One USDC, in stroops.
    pub const USDC: i128 = 10_000_000;
    /// 10 USDC per token.
    pub const PRICE: i128 = 10 * USDC;
    pub const COOLING_OFF: u64 = 5 * 86_400;
    /// 750 of the 1,000 tokens must sell.
    pub const MIN_PERCENT: u32 = 75;
    /// What each investor holds in USDC at the start, and may invest.
    pub const WALLET: i128 = 10_000 * USDC;
    /// 2026-10-15 00:00 UTC.
    pub const T0: u64 = 1_792_108_800;
    pub const HOUR: u64 = 3_600;
    pub const DAY: u64 = 86_400;

    pub struct Setup<'a> {
        pub e: Env,
        pub allowlist: OfferAllowlistClient<'a>,
        pub usdc: TokenClient<'a>,
        pub offers: OfferFactoryClient<'a>,
        pub distributors: OfferDistributorFactoryClient<'a>,
        pub holdings_distributors: OfferHoldingsDistributorFactoryClient<'a>,
        /// The platform hot key: deployer on the three factories,
        /// allocator on the allowlist.
        pub hot_key: Address,
        /// The tokenizer's treasury: owner of the sale and both distributors,
        /// admin of the token.
        pub treasury: Address,
        pub alice: Address,
        pub bob: Address,
        pub carol: Address,
    }

    /// One offering's token and sale, as `create_offer` returned them.
    pub struct Offering<'a> {
        pub token: token::Client<'a>,
        pub sale: sale::Client<'a>,
    }

    pub fn setup<'a>() -> Setup<'a> {
        let e = Env::default();
        e.mock_all_auths();
        e.ledger().set_timestamp(T0);
        let owner = Address::generate(&e);
        let platform = Address::generate(&e);
        let hot_key = Address::generate(&e);
        let treasury = Address::generate(&e);

        let usdc_id = e
            .register_stellar_asset_contract_v2(Address::generate(&e))
            .address();
        let allowlist_id = e.register(OfferAllowlist, (owner.clone(), vec![&e, hot_key.clone()]));

        let offers_id = e.register(
            OfferFactory,
            (
                owner.clone(),
                FactoryConfig {
                    allowlist: allowlist_id.clone(),
                    payment_asset: usdc_id.clone(),
                    platform: platform.clone(),
                },
                WasmHashes {
                    token: e.deployer().upload_contract_wasm(token::WASM),
                    sale: e.deployer().upload_contract_wasm(sale::WASM),
                },
            ),
        );
        let distributors_id = e.register(
            OfferDistributorFactory,
            (
                owner.clone(),
                platform.clone(),
                e.deployer().upload_contract_wasm(distributor::WASM),
            ),
        );
        let holdings_id = e.register(
            OfferHoldingsDistributorFactory,
            (
                owner.clone(),
                offer_holdings_distributor_factory::FactoryConfig {
                    payment_asset: usdc_id.clone(),
                    platform,
                },
                e.deployer().upload_contract_wasm(holdings::WASM),
            ),
        );

        let allowlist = OfferAllowlistClient::new(&e, &allowlist_id);
        allowlist.grant_role(
            &offers_id,
            &Symbol::new(&e, offer_allowlist::ALLOCATOR),
            &owner,
        );
        let offers = OfferFactoryClient::new(&e, &offers_id);
        let distributors = OfferDistributorFactoryClient::new(&e, &distributors_id);
        let holdings_distributors = OfferHoldingsDistributorFactoryClient::new(&e, &holdings_id);
        offers.set_deployer(&hot_key, &true);
        distributors.set_deployer(&hot_key, &true);
        holdings_distributors.set_deployer(&hot_key, &true);

        let usdc_admin = StellarAssetClient::new(&e, &usdc_id);
        let alice = Address::generate(&e);
        let bob = Address::generate(&e);
        let carol = Address::generate(&e);
        for investor in [&alice, &bob, &carol] {
            usdc_admin.mint(investor, &WALLET);
        }

        Setup {
            usdc: TokenClient::new(&e, &usdc_id),
            allowlist,
            offers,
            distributors,
            holdings_distributors,
            e,
            hot_key,
            treasury,
            alice,
            bob,
            carol,
        }
    }

    impl<'a> Setup<'a> {
        pub fn salt(&self, byte: u8) -> BytesN<32> {
            BytesN::from_array(&self.e, &[byte; 32])
        }

        /// The hot key creates the standard offering and gives each
        /// investor an allocation of their whole wallet.
        pub fn create_offering(&self) -> Offering<'a> {
            let (token, sale) = self.offers.create_offer(
                &self.salt(1),
                &self.treasury,
                &OfferingMetadata {
                    name: String::from_str(&self.e, "Edificio Aurora"),
                    symbol: String::from_str(&self.e, "AUR"),
                    offer_uri: String::from_str(&self.e, "ipfs://offering-v1"),
                },
                &SUPPLY,
                &SaleConfig {
                    price: PRICE,
                    cooling_off_secs: COOLING_OFF,
                    min_success_percent: MIN_PERCENT,
                },
                &self.hot_key,
            );
            let mut entries = vec![&self.e];
            for investor in [&self.alice, &self.bob, &self.carol] {
                entries.push_back(AllocationEntry {
                    investor: investor.clone(),
                    max: WALLET,
                    enabled: true,
                });
            }
            self.allowlist.set_allocations(&entries, &self.hot_key);
            Offering {
                token: token::Client::new(&self.e, &token),
                sale: sale::Client::new(&self.e, &sale),
            }
        }

        /// `investor` buys `tokens` tokens.
        pub fn buy(&self, offering: &Offering, investor: &Address, tokens: i128) {
            offering.sale.buy(investor, &(tokens * PRICE));
        }

        pub fn advance(&self, secs: u64) {
            self.e.ledger().with_mut(|l| l.timestamp += secs);
        }

        pub fn now(&self) -> u64 {
            self.e.ledger().timestamp()
        }

        /// What the allowlist counts as used by `investor` this month.
        pub fn used(&self, investor: &Address) -> i128 {
            self.allowlist.allocation(investor).consumed
        }
    }

    /// The contract error with code `n`.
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
