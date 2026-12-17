//! One call creates the token and the sale, wired and Active.
use soroban_sdk::{
    testutils::{Address as _, Events as _},
    Event as _, Symbol,
};

use super::{emitted, sale, setup, COOLING_OFF, MIN_PERCENT, PRICE, SUPPLY};
use crate::events::OfferCreated;

#[test]
fn create_offer_returns_the_addresses_the_salt_gives() {
    let s = setup();
    let salt = s.salt(1);
    let predicted = s.client.offer_addresses(&salt);
    let created = s.create(&salt);
    assert_eq!(created, predicted);
    assert_ne!(created.0, created.1);
    assert!(s.exists(&created.0));
    assert!(s.exists(&created.1));
}

#[test]
fn the_token_is_built_from_the_arguments_and_the_stored_platform() {
    let s = setup();
    let (token_id, sale_id) = s.create(&s.salt(1));
    let token = s.token(&token_id);

    assert_eq!(token.admin(), s.treasury);
    assert_eq!(token.xfer_admin(), s.treasury);
    assert_eq!(token.pauser(), s.platform);
    assert_eq!(token.upgrader(), s.platform);
    assert_eq!(token.name(), super::metadata(&s.e).name);
    assert_eq!(token.symbol(), super::metadata(&s.e).symbol);
    assert_eq!(token.offer_uri(), super::metadata(&s.e).offer_uri);

    // The whole supply sits on the sale, the only whitelisted account.
    assert_eq!(token.total_supply(), SUPPLY);
    assert_eq!(token.balance(&sale_id), SUPPLY);
    assert_eq!(token.initial_holder(), Some(sale_id.clone()));
    assert!(token.is_transfer_whitelisted(&sale_id));
    assert!(!token.is_transfer_whitelisted(&s.id));
    assert!(!token.is_transfer_whitelisted(&s.treasury));
    assert_eq!(token.balance(&s.id), 0);
}

#[test]
fn the_sale_is_built_from_the_arguments_and_the_stored_values() {
    let s = setup();
    let (token_id, sale_id) = s.create(&s.salt(1));
    let sale = s.sale(&sale_id);

    let powers = sale.powers();
    assert_eq!(powers.owner, s.treasury);
    assert_eq!(powers.pauser, s.platform);
    assert_eq!(powers.upgrader, s.platform);
    let contracts = sale.contracts();
    assert_eq!(contracts.token, token_id);
    assert_eq!(contracts.payment_asset, s.usdc.address);
    assert_eq!(contracts.allowlist, s.allowlist.address);
    let config = sale.config();
    assert_eq!(config.price, PRICE);
    assert_eq!(config.cooling_off_secs, COOLING_OFF);
    assert_eq!(config.min_success_percent, MIN_PERCENT);
}

#[test]
fn the_sale_is_active_and_holds_the_sale_role() {
    let s = setup();
    let (_, sale_id) = s.create(&s.salt(1));
    assert_eq!(s.sale(&sale_id).state(), sale::SaleState::Active);
    let role = Symbol::new(&s.e, offer_allowlist::SALE);
    assert!(s.allowlist.has_role(&sale_id, &role).is_some());
    // The factory granted the role; it did not take it for itself.
    assert!(s.allowlist.has_role(&s.id, &role).is_none());
}

/// The factory's own record of a creation is one event, the last of the
/// call, after those of the contracts it created and called.
#[test]
fn create_offer_emits_offer_created_last() {
    let s = setup();
    let salt = s.salt(1);
    let (token, sale) = s.create(&salt);
    let ev = OfferCreated {
        salt,
        token: token.clone(),
        sale: sale.clone(),
    };
    assert_eq!(emitted(&s.e, &s.id), [ev.to_xdr(&s.e, &s.id)]);
    let all = s.e.events().all();
    assert_eq!(all.events().last().unwrap(), &ev.to_xdr(&s.e, &s.id));
    assert!(!emitted(&s.e, &token).is_empty());
    assert!(!emitted(&s.e, &sale).is_empty());
    assert!(!emitted(&s.e, &s.allowlist.address).is_empty());
}

/// End to end: an investor buys from an offering the factory created,
/// with nothing done to it after the creation.
#[test]
fn an_investor_buys_from_a_created_offering() {
    let s = setup();
    let (token_id, sale_id) = s.create(&s.salt(1));
    s.allow(&s.alice, 100 * PRICE);
    s.usdc_admin.mint(&s.alice, &(100 * PRICE));

    s.sale(&sale_id).buy(&s.alice, &(100 * PRICE));

    assert_eq!(s.usdc.balance(&sale_id), 100 * PRICE);
    assert_eq!(s.usdc.balance(&s.alice), 0);
    assert_eq!(s.sale(&sale_id).accounting().sold_tokens, 100);
    // Tokens leave the sale only at release.
    assert_eq!(s.token(&token_id).balance(&sale_id), SUPPLY);
}

#[test]
fn different_salts_give_separate_offerings() {
    let s = setup();
    let first = s.create(&s.salt(1));
    let second = s.create(&s.salt(2));
    assert_ne!(first.0, second.0);
    assert_ne!(first.1, second.1);
    assert_eq!(s.token(&first.0).balance(&first.1), SUPPLY);
    assert_eq!(s.token(&second.0).balance(&second.1), SUPPLY);
    assert_eq!(s.sale(&second.1).contracts().token, second.0);
}

/// The addresses follow from the factory and the salt alone: not from who
/// calls, and not from the offering's values.
#[test]
fn the_addresses_do_not_depend_on_the_caller() {
    let s = setup();
    let other = soroban_sdk::Address::generate(&s.e);
    s.client.set_deployer(&other, &true);
    let salt = s.salt(1);
    let predicted = s.client.offer_addresses(&salt);
    let created = s.client.create_offer(
        &salt,
        &s.treasury,
        &super::metadata(&s.e),
        &(2 * SUPPLY),
        &super::sale_config(),
        &other,
    );
    assert_eq!(created, predicted);
}
