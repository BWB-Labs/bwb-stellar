//! Tests drive the factory through its generated client, as the backend
//! would. The distributor is the real one, deployed by the factory from
//! the WASM `scripts/test.sh` builds.
#![cfg(test)]
extern crate std;

#[cfg(fixture_missing)]
#[test]
fn the_wasms_are_built() {
    panic!(
        "the WASMs these tests deploy are not built: run scripts/test.sh, which builds \
         offer-holdings-distributor and offer-holdings-distributor-factory-upgrade-fixture with the Stellar \
         CLI and then runs cargo test"
    );
}

#[cfg(not(fixture_missing))]
mod create;
#[cfg(not(fixture_missing))]
mod fuzz;
#[cfg(not(fixture_missing))]
mod upgrade;

#[cfg(not(fixture_missing))]
pub use with_wasm::*;

#[cfg(not(fixture_missing))]
mod with_wasm {
    use soroban_sdk::{
        testutils::{Address as _, Events as _},
        xdr, Address, BytesN, Env, InvokeError,
    };

    use crate::{
        FactoryConfig, OfferHoldingsDistributorFactory, OfferHoldingsDistributorFactoryClient,
    };

    pub mod distributor {
        soroban_sdk::contractimport!(
            file = "../../target/fixtures/offer_holdings_distributor.wasm"
        );
    }

    /// One deployed factory with the hot key already a deployer. Auths are
    /// mocked; authorization tests replace the mocks per call.
    pub struct Setup<'a> {
        pub e: Env,
        pub id: Address,
        pub client: OfferHoldingsDistributorFactoryClient<'a>,
        pub hash: BytesN<32>,
        /// The platform multisig: the factory's owner.
        pub owner: Address,
        /// The pauser and upgrader of what the factory creates. A
        /// different account from the owner, so a test can tell them apart.
        pub platform: Address,
        /// The platform hot key: a deployer here.
        pub hot_key: Address,
        /// The owner of the distributor in `create`.
        pub treasury: Address,
        /// The offering's quota token in `create`. The distributor reads
        /// it only in a deposit or a claim, so an address is enough here.
        pub token: Address,
        pub payment_asset: Address,
        pub stranger: Address,
    }

    pub fn setup<'a>() -> Setup<'a> {
        setup_in(Env::default())
    }

    /// `setup()` in a given environment, e.g. one that writes no test
    /// snapshot.
    pub fn setup_in<'a>(e: Env) -> Setup<'a> {
        e.mock_all_auths();
        let owner = Address::generate(&e);
        let platform = Address::generate(&e);
        let hot_key = Address::generate(&e);
        let treasury = Address::generate(&e);
        let stranger = Address::generate(&e);
        let token = Address::generate(&e);
        let payment_asset = Address::generate(&e);
        let hash = e.deployer().upload_contract_wasm(distributor::WASM);
        let id = e.register(
            OfferHoldingsDistributorFactory,
            (
                owner.clone(),
                FactoryConfig {
                    payment_asset: payment_asset.clone(),
                    platform: platform.clone(),
                },
                hash.clone(),
            ),
        );
        let client = OfferHoldingsDistributorFactoryClient::new(&e, &id);
        client.set_deployer(&hot_key, &true);
        Setup {
            client,
            hash,
            id,
            e,
            owner,
            platform,
            hot_key,
            treasury,
            token,
            payment_asset,
            stranger,
        }
    }

    impl<'a> Setup<'a> {
        pub fn salt(&self, byte: u8) -> BytesN<32> {
            BytesN::from_array(&self.e, &[byte; 32])
        }

        /// The hot key creates a distributor for the treasury under `salt`.
        pub fn create(&self, salt: &BytesN<32>) -> Address {
            self.client
                .create(salt, &self.treasury, &self.token, &self.hot_key)
        }

        pub fn distributor(&self, id: &Address) -> distributor::Client<'a> {
            distributor::Client::new(&self.e, id)
        }

        /// Whether a contract exists at `id`.
        pub fn exists(&self, id: &Address) -> bool {
            self.distributor(id).try_schema_version().is_ok()
        }
    }

    /// The events `id` emitted in the last invocation.
    pub fn emitted(e: &Env, id: &Address) -> super::std::vec::Vec<xdr::ContractEvent> {
        e.events().all().filter_by_contract(id).events().to_vec()
    }

    /// The contract error a failed call carries.
    pub fn code(n: u32) -> soroban_sdk::Error {
        soroban_sdk::Error::from_contract_error(n)
    }

    /// What the caller of a factory sees when the host refuses a
    /// deployment, e.g. at an address a contract already holds.
    pub fn deployment_failed() -> soroban_sdk::Error {
        soroban_sdk::Error::from_type_and_code(
            xdr::ScErrorType::Context,
            xdr::ScErrorCode::InvalidAction,
        )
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
