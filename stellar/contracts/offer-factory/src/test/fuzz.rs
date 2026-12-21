//! Input-property fuzzing of `create_offer`: random salts and random
//! arguments, one creation per case, through the factory's client.
//!
//! The arguments and the checks are plain functions (`Args::create`,
//! `check_created`, `check_nothing_at`, ...) so a cargo-fuzz target could
//! drive them too.
use super::std::string::String as StdString;
use proptest::prelude::*;
use soroban_sdk::{
    testutils::{Address as _, EnvTestConfig},
    Address, Bytes, BytesN, Env, String, Symbol,
};

use super::{code, constructor_failed, err, sale, setup_in, Setup, TryResult};
use crate::{FactoryError, OfferingMetadata, SaleConfig};

/// The sale's bounds, as its constructor and `activate` check them.
const MIN_COOLING_OFF: u64 = 86_400;
const MAX_COOLING_OFF: u64 = 365 * 86_400;
const MIN_PERCENT: u32 = 10;
const MAX_PERCENT: u32 = 100;
const MAX_SUPPLY: i128 = i128::MAX / 100;
/// The token's bound on the URI, in bytes.
const MAX_URI_LEN: usize = 256;

/// The sale's code for a config it refuses, which `activate` returns
/// unchanged for a supply above `MAX_SUPPLY`.
const SALE_INVALID_CONFIG: u32 = 6216;

/// A factory in an environment that writes no snapshot when dropped, which
/// would otherwise cost more than the case itself.
fn fuzz_setup<'a>() -> Setup<'a> {
    setup_in(Env::new_with_config(EnvTestConfig {
        capture_snapshot_at_drop: false,
    }))
}

/// Who the treasury of a creation is: a fresh account or one of the parties
/// the factory already knows.
#[derive(Clone, Copy, Debug)]
enum Party {
    Fresh,
    Owner,
    Platform,
    HotKey,
    Factory,
}

impl Party {
    fn address(self, s: &Setup) -> Address {
        match self {
            Party::Fresh => Address::generate(&s.e),
            Party::Owner => s.owner.clone(),
            Party::Platform => s.platform.clone(),
            Party::HotKey => s.hot_key.clone(),
            Party::Factory => s.id.clone(),
        }
    }
}

fn party() -> impl Strategy<Value = Party> {
    prop_oneof![
        Just(Party::Fresh),
        Just(Party::Owner),
        Just(Party::Platform),
        Just(Party::HotKey),
        Just(Party::Factory),
    ]
}

/// The arguments of one `create_offer`, apart from the caller.
#[derive(Clone, Debug)]
struct Args {
    salt: [u8; 32],
    treasury: Party,
    name: StdString,
    symbol: StdString,
    offer_uri: StdString,
    supply: i128,
    price: i128,
    cooling_off_secs: u64,
    min_success_percent: u32,
}

/// The values `create_offer` was called with, in the contracts' types.
struct Sent {
    salt: BytesN<32>,
    treasury: Address,
    metadata: OfferingMetadata,
    supply: i128,
    config: SaleConfig,
}

impl Args {
    fn sent(&self, s: &Setup) -> Sent {
        Sent {
            salt: BytesN::from_array(&s.e, &self.salt),
            treasury: self.treasury.address(s),
            metadata: OfferingMetadata {
                name: String::from_str(&s.e, &self.name),
                symbol: String::from_str(&s.e, &self.symbol),
                offer_uri: String::from_str(&s.e, &self.offer_uri),
            },
            supply: self.supply,
            config: SaleConfig {
                price: self.price,
                cooling_off_secs: self.cooling_off_secs,
                min_success_percent: self.min_success_percent,
            },
        }
    }
}

/// `caller` creates the offering `sent` describes.
fn try_create(s: &Setup, sent: &Sent, caller: &Address) -> TryResult<(Address, Address)> {
    s.client.try_create_offer(
        &sent.salt,
        &sent.treasury,
        &sent.metadata,
        &sent.supply,
        &sent.config,
        caller,
    )
}

fn text(max: usize) -> impl Strategy<Value = StdString> {
    proptest::string::string_regex(&super::std::format!("[ -~]{{0,{max}}}")).unwrap()
}

/// Arguments every constructor and `activate` accept.
fn valid_args() -> impl Strategy<Value = Args> {
    (
        any::<[u8; 32]>(),
        party(),
        text(32),
        text(12),
        text(MAX_URI_LEN),
        1..=MAX_SUPPLY,
        1..=i128::MAX,
        MIN_COOLING_OFF..=MAX_COOLING_OFF,
        MIN_PERCENT..=MAX_PERCENT,
    )
        .prop_map(
            |(salt, treasury, name, symbol, offer_uri, supply, price, cooling, percent)| Args {
                salt,
                treasury,
                name,
                symbol,
                offer_uri,
                supply,
                price,
                cooling_off_secs: cooling,
                min_success_percent: percent,
            },
        )
}

/// Where the host puts a contract the factory deploys for `salt` under
/// `name`: at sha256(salt ‖ name), worked out here and not by the factory,
/// as the backend does off-chain.
fn derived(s: &Setup, salt: &BytesN<32>, name: &[u8]) -> Address {
    let mut bytes = Bytes::from_array(&s.e, &salt.to_array());
    bytes.extend_from_slice(name);
    let sub_salt: BytesN<32> = s.e.crypto().sha256(&bytes).into();
    s.e.deployer()
        .with_address(s.id.clone(), sub_salt)
        .deployed_address()
}

/// The created token and sale are at the addresses the salt gives, both by
/// the factory's prediction and by the host's derivation, and are wired as
/// `sent` asked, with the factory's stored values for the rest.
fn check_created(s: &Setup, sent: &Sent, created: &(Address, Address)) {
    let (token_id, sale_id) = created;
    assert_eq!(created, &s.client.offer_addresses(&sent.salt));
    assert_eq!(*token_id, derived(s, &sent.salt, b"token"));
    assert_eq!(*sale_id, derived(s, &sent.salt, b"sale"));

    let token = s.token(token_id);
    assert_eq!(token.admin(), sent.treasury);
    assert_eq!(token.xfer_admin(), sent.treasury);
    assert_eq!(token.pauser(), s.platform);
    assert_eq!(token.upgrader(), s.platform);
    assert_eq!(token.name(), sent.metadata.name);
    assert_eq!(token.symbol(), sent.metadata.symbol);
    assert_eq!(token.offer_uri(), sent.metadata.offer_uri);
    assert_eq!(token.total_supply(), sent.supply);
    assert_eq!(token.balance(sale_id), sent.supply);
    assert_eq!(token.initial_holder(), Some(sale_id.clone()));
    assert!(token.is_transfer_whitelisted(sale_id));

    let sale = s.sale(sale_id);
    let powers = sale.powers();
    assert_eq!(powers.owner, sent.treasury);
    assert_eq!(powers.pauser, s.platform);
    assert_eq!(powers.upgrader, s.platform);
    let contracts = sale.contracts();
    assert_eq!(contracts.token, *token_id);
    assert_eq!(contracts.payment_asset, s.usdc.address);
    assert_eq!(contracts.allowlist, s.allowlist.address);
    let config = sale.config();
    assert_eq!(config.price, sent.config.price);
    assert_eq!(config.cooling_off_secs, sent.config.cooling_off_secs);
    assert_eq!(config.min_success_percent, sent.config.min_success_percent);
    assert_eq!(sale.state(), sale::SaleState::Active);
    assert_eq!(sale.accounting().supply, sent.supply);
    let role = Symbol::new(&s.e, offer_allowlist::SALE);
    assert!(s.allowlist.has_role(sale_id, &role).is_some());
}

/// Neither contract exists at the addresses `salt` gives.
fn check_nothing_at(s: &Setup, salt: &BytesN<32>) {
    let (token, sale) = s.client.offer_addresses(salt);
    assert!(!s.exists(&token));
    assert!(!s.exists(&sale));
}

/// One way to break otherwise valid arguments, with the value that breaks
/// them.
#[derive(Clone, Debug)]
enum Breakage {
    CoolingOffTooShort(u64),
    CoolingOffTooLong(u64),
    PercentTooLow(u32),
    PercentTooHigh(u32),
    PriceNotPositive(i128),
    SupplyNotPositive(i128),
    SupplyAboveMax(i128),
    UriTooLong(StdString),
}

fn breakage() -> impl Strategy<Value = Breakage> {
    prop_oneof![
        (0..MIN_COOLING_OFF).prop_map(Breakage::CoolingOffTooShort),
        (MAX_COOLING_OFF + 1..=u64::MAX).prop_map(Breakage::CoolingOffTooLong),
        (0..MIN_PERCENT).prop_map(Breakage::PercentTooLow),
        (MAX_PERCENT + 1..=u32::MAX).prop_map(Breakage::PercentTooHigh),
        (i128::MIN..=0).prop_map(Breakage::PriceNotPositive),
        (i128::MIN..=0).prop_map(Breakage::SupplyNotPositive),
        (MAX_SUPPLY + 1..=i128::MAX).prop_map(Breakage::SupplyAboveMax),
        proptest::string::string_regex(&super::std::format!("[ -~]{{{},600}}", MAX_URI_LEN + 1))
            .unwrap()
            .prop_map(Breakage::UriTooLong),
    ]
}

impl Breakage {
    /// Applies the breakage to `args`.
    fn apply(&self, args: &mut Args) {
        match self.clone() {
            Breakage::CoolingOffTooShort(v) | Breakage::CoolingOffTooLong(v) => {
                args.cooling_off_secs = v
            }
            Breakage::PercentTooLow(v) | Breakage::PercentTooHigh(v) => {
                args.min_success_percent = v
            }
            Breakage::PriceNotPositive(v) => args.price = v,
            Breakage::SupplyNotPositive(v) | Breakage::SupplyAboveMax(v) => args.supply = v,
            Breakage::UriTooLong(v) => args.offer_uri = v,
        }
    }

    /// The error the caller gets: the host's own when a constructor
    /// refuses, the sale's code when `activate` does.
    fn expected(&self) -> soroban_sdk::Error {
        match self {
            Breakage::SupplyAboveMax(_) => code(SALE_INVALID_CONFIG),
            _ => constructor_failed(),
        }
    }
}

/// Who calls `create_offer` without being a deployer.
#[derive(Clone, Copy, Debug)]
enum Outsider {
    Party(Party),
    /// The hot key after the owner removed it.
    RemovedDeployer,
}

fn outsider() -> impl Strategy<Value = Outsider> {
    prop_oneof![
        Just(Outsider::Party(Party::Fresh)),
        Just(Outsider::Party(Party::Owner)),
        Just(Outsider::Party(Party::Platform)),
        Just(Outsider::Party(Party::Factory)),
        Just(Outsider::RemovedDeployer),
    ]
}

impl Outsider {
    /// Makes the outsider one, removing the hot key as deployer for
    /// `RemovedDeployer`, and returns its address.
    fn set_up(self, s: &Setup) -> Address {
        match self {
            Outsider::Party(p) => p.address(s),
            Outsider::RemovedDeployer => {
                s.client.set_deployer(&s.hot_key, &false);
                s.hot_key.clone()
            }
        }
    }
}

proptest! {
    /// A valid creation lands at the addresses the salt predicts, wired as
    /// asked; sending the same salt again, whatever its other arguments,
    /// is refused and leaves the first offering as it was. The host
    /// refuses to deploy over the token, and the caller sees the failed
    /// deployment as `constructor_failed()`, the same error a refusing
    /// constructor gives.
    #[test]
    fn a_valid_offer_lands_where_its_salt_says_and_only_once(
        first in valid_args(),
        again in valid_args(),
    ) {
        let s = fuzz_setup();
        let sent = first.sent(&s);
        check_nothing_at(&s, &sent.salt);

        let created = try_create(&s, &sent, &s.hot_key)
            .expect("valid arguments are accepted")
            .unwrap();
        check_created(&s, &sent, &created);

        let resent = Sent { salt: sent.salt.clone(), ..again.sent(&s) };
        prop_assert_eq!(err(try_create(&s, &resent, &s.hot_key)), constructor_failed());
        check_created(&s, &sent, &created);
    }

    /// Arguments a constructor or `activate` refuses fail the whole call
    /// and leave no contract at either address the salt gives.
    #[test]
    fn an_invalid_offer_is_refused_and_creates_nothing(
        mut args in valid_args(),
        broken in breakage(),
    ) {
        let s = fuzz_setup();
        broken.apply(&mut args);
        let sent = args.sent(&s);
        prop_assert_eq!(err(try_create(&s, &sent, &s.hot_key)), broken.expected());
        check_nothing_at(&s, &sent.salt);
    }

    /// Only a deployer creates: anyone else is refused with 6500, even
    /// with valid arguments, and nothing is created.
    #[test]
    fn a_caller_that_is_not_a_deployer_is_refused(
        args in valid_args(),
        who in outsider(),
    ) {
        let s = fuzz_setup();
        let caller = who.set_up(&s);
        let sent = args.sent(&s);
        prop_assert_eq!(
            err(try_create(&s, &sent, &caller)),
            code(FactoryError::NotDeployer as u32)
        );
        check_nothing_at(&s, &sent.salt);
    }
}
