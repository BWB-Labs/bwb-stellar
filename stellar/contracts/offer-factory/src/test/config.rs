//! The stored values: what the constructor writes, and what each setter
//! changes for the offerings created after it.
use soroban_sdk::{
    testutils::{storage::Instance as _, Address as _, Events as _, Ledger as _},
    Address, Event as _, Symbol,
};

use super::{emitted, setup, token};
use crate::events::{AllowlistSet, Configured, PaymentAssetSet, PlatformSet};
use crate::{SALE, TOKEN};
use factory_core::events::WasmHashSet;

#[test]
fn the_constructor_stores_everything() {
    let s = setup();
    assert_eq!(s.client.owner(), s.owner);
    assert_eq!(s.client.schema_version(), 1);
    let config = s.client.config();
    assert_eq!(config.allowlist, s.allowlist.address);
    assert_eq!(config.payment_asset, s.usdc.address);
    assert_eq!(config.platform, s.platform);
    assert_eq!(
        s.client.wasm_hash(&Symbol::new(&s.e, TOKEN)),
        Some(s.token_hash.clone())
    );
    assert_eq!(
        s.client.wasm_hash(&Symbol::new(&s.e, SALE)),
        Some(s.sale_hash.clone())
    );
    // Nobody creates until the owner says who.
    assert!(!s.client.is_deployer(&s.owner));
    assert!(s.client.is_deployer(&s.hot_key));
}

#[test]
fn the_constructor_emits_the_hashes_then_configured() {
    let e = soroban_sdk::Env::default();
    let owner = Address::generate(&e);
    let config = crate::FactoryConfig {
        allowlist: Address::generate(&e),
        payment_asset: Address::generate(&e),
        platform: Address::generate(&e),
    };
    let hashes = crate::WasmHashes {
        token: soroban_sdk::BytesN::from_array(&e, &[1; 32]),
        sale: soroban_sdk::BytesN::from_array(&e, &[2; 32]),
    };
    let id = e.register(
        crate::OfferFactory,
        (owner.clone(), config.clone(), hashes.clone()),
    );
    assert_eq!(
        emitted(&e, &id),
        [
            WasmHashSet {
                name: Symbol::new(&e, TOKEN),
                hash: hashes.token,
            }
            .to_xdr(&e, &id),
            WasmHashSet {
                name: Symbol::new(&e, SALE),
                hash: hashes.sale,
            }
            .to_xdr(&e, &id),
            Configured {
                owner,
                allowlist: config.allowlist,
                payment_asset: config.payment_asset,
                platform: config.platform,
            }
            .to_xdr(&e, &id),
        ]
    );
}

#[test]
fn a_new_platform_reaches_only_later_offerings() {
    let s = setup();
    let (old_token, old_sale) = s.create(&s.salt(1));
    let new_platform = Address::generate(&s.e);

    s.client.set_platform(&new_platform);
    let ev = PlatformSet {
        platform: new_platform.clone(),
    };
    assert_eq!(emitted(&s.e, &s.id), [ev.to_xdr(&s.e, &s.id)]);
    assert_eq!(s.client.config().platform, new_platform);

    let (token, sale) = s.create(&s.salt(2));
    assert_eq!(s.token(&token).upgrader(), new_platform);
    assert_eq!(s.token(&token).pauser(), new_platform);
    assert_eq!(s.sale(&sale).powers().upgrader, new_platform);
    assert_eq!(s.sale(&sale).powers().pauser, new_platform);
    assert_eq!(s.token(&old_token).upgrader(), s.platform);
    assert_eq!(s.sale(&old_sale).powers().pauser, s.platform);
}

#[test]
fn a_new_payment_asset_reaches_only_later_offerings() {
    let s = setup();
    let (_, old_sale) = s.create(&s.salt(1));
    let other =
        s.e.register_stellar_asset_contract_v2(Address::generate(&s.e))
            .address();

    s.client.set_payment_asset(&other);
    let ev = PaymentAssetSet {
        payment_asset: other.clone(),
    };
    assert_eq!(emitted(&s.e, &s.id), [ev.to_xdr(&s.e, &s.id)]);

    let (_, sale) = s.create(&s.salt(2));
    assert_eq!(s.sale(&sale).contracts().payment_asset, other);
    assert_eq!(s.sale(&old_sale).contracts().payment_asset, s.usdc.address);
}

/// A new allowlist is used as soon as the factory is an allocator on it,
/// and not before.
#[test]
fn a_new_allowlist_needs_the_allocator_role_first() {
    let s = setup();
    let other = s.e.register(
        offer_allowlist::OfferAllowlist,
        (s.owner.clone(), soroban_sdk::Vec::<Address>::new(&s.e)),
    );
    let other_client = offer_allowlist::OfferAllowlistClient::new(&s.e, &other);

    s.client.set_allowlist(&other);
    let ev = AllowlistSet {
        allowlist: other.clone(),
    };
    assert_eq!(emitted(&s.e, &s.id), [ev.to_xdr(&s.e, &s.id)]);
    assert!(s.try_create(&s.salt(1)).is_err());

    other_client.grant_role(
        &s.id,
        &Symbol::new(&s.e, offer_allowlist::ALLOCATOR),
        &s.owner,
    );
    let (_, sale) = s.create(&s.salt(1));
    assert_eq!(s.sale(&sale).contracts().allowlist, other);
    let role = Symbol::new(&s.e, offer_allowlist::SALE);
    assert!(other_client.has_role(&sale, &role).is_some());
    assert!(s.allowlist.has_role(&sale, &role).is_none());
}

/// A new token hash changes what later creations deploy; a token that
/// exists keeps its code.
#[test]
fn a_new_hash_reaches_only_later_offerings() {
    let s = setup();
    let (old_token, _) = s.create(&s.salt(1));
    // Any other valid code will do as "the next version of the token":
    // the sale's is at hand, and its constructor refuses the token's
    // arguments, which is how the test sees which code ran.
    s.client
        .set_wasm_hash(&Symbol::new(&s.e, TOKEN), &s.sale_hash);
    assert!(s.try_create(&s.salt(2)).is_err());
    assert_eq!(token::Client::new(&s.e, &old_token).decimals(), 0);

    s.client
        .set_wasm_hash(&Symbol::new(&s.e, TOKEN), &s.token_hash);
    s.create(&s.salt(2));
}

/// A creation is a state-changing call like the others: it tops the
/// factory's instance up after a quiet month.
#[test]
fn a_creation_tops_the_instance_up() {
    let s = setup();
    s.e.ledger().with_mut(|l| l.sequence_number += 40 * 17_280);
    let ttl = || {
        s.e.as_contract(&s.id, || s.e.storage().instance().get_ttl())
    };
    let max = s.e.as_contract(&s.id, || s.e.storage().max_ttl());
    assert!(ttl() < max);
    s.create(&s.salt(1));
    assert_eq!(ttl(), max);
    let _ = s.e.events().all();
}
