//! A creation that fails creates nothing. The caller sees the code of the
//! contract that refused, except when a constructor refuses: the host
//! replaces that with an error of its own.
use soroban_sdk::{BytesN, String, Symbol};

use super::{
    code, constructor_failed, err, metadata, sale_config, setup, setup_without_allocator, Setup,
    SUPPLY,
};
use crate::{SaleConfig, SALE, TOKEN};

/// Neither contract exists at the addresses `salt` gives.
fn assert_nothing_created(s: &Setup, salt: &BytesN<32>) {
    let (token, sale) = s.client.offer_addresses(salt);
    assert!(!s.exists(&token));
    assert!(!s.exists(&sale));
}

/// A call sent twice cannot create a second token and sale: the second
/// fails in the host, and the first offering is untouched.
#[test]
fn a_salt_already_used_fails() {
    let s = setup();
    let salt = s.salt(1);
    let (token, sale) = s.create(&salt);
    assert!(s.try_create(&salt).is_err());
    assert_eq!(s.token(&token).balance(&sale), SUPPLY);
    assert_eq!(s.token(&token).total_supply(), SUPPLY);
}

/// The sale's constructor refuses a price of zero. The host hides a
/// constructor's own code (the sale's 6216) from the factory, so the
/// caller gets a host error; the code is in the diagnostic events. The
/// token, deployed just before in the same call, is undone with it.
#[test]
fn a_config_the_sale_refuses_creates_nothing() {
    let s = setup();
    let salt = s.salt(1);
    let r = s.client.try_create_offer(
        &salt,
        &s.treasury,
        &metadata(&s.e),
        &SUPPLY,
        &SaleConfig {
            price: 0,
            ..sale_config()
        },
        &s.hot_key,
    );
    assert_eq!(err(r), constructor_failed());
    assert_nothing_created(&s, &salt);
    // The salt is free again.
    s.create(&salt);
}

/// The token's constructor refuses a supply of zero (its 6007), hidden
/// the same way.
#[test]
fn a_supply_the_token_refuses_creates_nothing() {
    let s = setup();
    let salt = s.salt(1);
    let r = s.client.try_create_offer(
        &salt,
        &s.treasury,
        &metadata(&s.e),
        &0,
        &sale_config(),
        &s.hot_key,
    );
    assert_eq!(err(r), constructor_failed());
    assert_nothing_created(&s, &salt);
    // The same call with a supply the token takes goes through.
    s.create(&salt);
}

/// A URI longer than the token takes (its 6008), hidden the same way.
#[test]
fn a_uri_the_token_refuses_creates_nothing() {
    let s = setup();
    let salt = s.salt(1);
    let mut m = metadata(&s.e);
    m.offer_uri = String::from_str(&s.e, &"x".repeat(2_000));
    let r = s
        .client
        .try_create_offer(&salt, &s.treasury, &m, &SUPPLY, &sale_config(), &s.hot_key);
    assert_eq!(err(r), constructor_failed());
    assert_nothing_created(&s, &salt);
    // The same call with a URI the token takes goes through.
    s.create(&salt);
}

/// A refusal by `activate` is an ordinary call's, not a constructor's, so
/// its code reaches the caller unchanged: here the sale's 6216 for a
/// supply above what it accepts. Both contracts, already deployed in the
/// call, are undone.
#[test]
fn a_supply_activate_refuses_fails_with_the_sales_code() {
    let s = setup();
    let salt = s.salt(1);
    let r = s.client.try_create_offer(
        &salt,
        &s.treasury,
        &metadata(&s.e),
        &(i128::MAX / 100 + 1),
        &sale_config(),
        &s.hot_key,
    );
    assert_eq!(err(r), code(6216));
    assert_nothing_created(&s, &salt);
}

/// Without `allocator` on the allowlist the grant is refused with
/// OpenZeppelin's code (2000), and the token and the sale deployed before
/// it are undone.
#[test]
fn a_factory_that_is_not_an_allocator_creates_nothing() {
    let s = setup_without_allocator();
    let salt = s.salt(1);
    assert_eq!(err(s.try_create(&salt)), code(2000));
    assert_nothing_created(&s, &salt);
}

/// A hash that was never uploaded is accepted by the setter and fails the
/// next creation, whichever of the two it is.
#[test]
fn a_hash_that_was_never_uploaded_fails_the_creation() {
    for name in [TOKEN, SALE] {
        let s = setup();
        let salt = s.salt(1);
        s.client.set_wasm_hash(
            &Symbol::new(&s.e, name),
            &BytesN::from_array(&s.e, &[7; 32]),
        );
        assert!(s.try_create(&salt).is_err());
        assert_nothing_created(&s, &salt);
    }
}

/// Swapping the two hashes by mistake fails too: each constructor refuses
/// the other's arguments.
#[test]
fn hashes_under_the_wrong_names_fail_the_creation() {
    let s = setup();
    let salt = s.salt(1);
    s.client
        .set_wasm_hash(&Symbol::new(&s.e, TOKEN), &s.sale_hash);
    s.client
        .set_wasm_hash(&Symbol::new(&s.e, SALE), &s.token_hash);
    assert!(s.try_create(&salt).is_err());
    assert_nothing_created(&s, &salt);
}
