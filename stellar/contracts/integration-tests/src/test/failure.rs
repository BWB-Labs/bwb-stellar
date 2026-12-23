//! An offering the treasury cancels: everyone is refunded and the treasury
//! takes the tokens back.
use soroban_sdk::vec;

use super::*;

#[test]
fn a_cancelled_offering_refunds_every_investor_and_returns_the_tokens() {
    let s = setup();
    let offering = s.create_offering();
    let (sale, token) = (&offering.sale, &offering.token);
    let sale_id = sale.address.clone();

    s.buy(&offering, &s.alice, 400);
    s.advance(DAY);
    s.buy(&offering, &s.bob, 200);
    s.buy(&offering, &s.bob, 100);
    assert_eq!(s.usdc.balance(&sale_id), 700 * PRICE);
    assert_eq!(s.used(&s.bob), 300 * PRICE);

    sale.cancel(&s.treasury);
    assert_eq!(sale.state(), sale::SaleState::Failed);
    assert_eq!(err(sale.try_buy(&s.carol, &PRICE)), code(6201));

    // Anyone refunds; both investors get every stroop and their room back.
    sale.refund(&vec![&s.e, s.alice.clone(), s.bob.clone()]);
    assert_eq!(s.usdc.balance(&s.alice), WALLET);
    assert_eq!(s.usdc.balance(&s.bob), WALLET);
    assert_eq!(s.usdc.balance(&sale_id), 0);
    assert_eq!(s.used(&s.alice), 0);
    assert_eq!(s.used(&s.bob), 0);
    assert_eq!(sale.reservation(&s.alice), None);
    assert_eq!(sale.reservation(&s.bob), None);
    let accounting = sale.accounting();
    assert_eq!(accounting.sold_tokens, 0);
    assert_eq!(accounting.raised, 0);

    // The treasury takes the whole supply back; nothing was burned.
    sale.withdraw_tokens(&s.treasury, &SUPPLY, &s.treasury);
    assert_eq!(token.balance(&s.treasury), SUPPLY);
    assert_eq!(token.balance(&sale_id), 0);
    assert_eq!(token.total_supply(), SUPPLY);
}
