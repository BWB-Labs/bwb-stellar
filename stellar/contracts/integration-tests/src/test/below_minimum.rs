//! An offering that sells less than its minimum: it cannot close, so the
//! treasury cancels it and everyone is refunded.
use soroban_sdk::vec;

use super::*;

#[test]
fn an_offering_below_its_minimum_cannot_close_and_ends_in_cancel_and_refund() {
    let s = setup();
    let offering = s.create_offering();
    let (sale, token) = (&offering.sale, &offering.token);
    let sale_id = sale.address.clone();

    // 749 of 1,000 sold: one token short of the 75% minimum.
    s.buy(&offering, &s.alice, 500);
    s.buy(&offering, &s.bob, 249);
    assert_eq!(err(sale.try_close(&s.treasury)), code(6228));
    assert_eq!(sale.state(), sale::SaleState::Active);

    // Still refused once every window has run out.
    s.advance(COOLING_OFF + 1);
    assert_eq!(err(sale.try_close(&s.treasury)), code(6228));
    assert_eq!(err(sale.try_finalize()), code(6221));
    assert_eq!(sale.state(), sale::SaleState::Active);

    sale.cancel(&s.treasury);
    assert_eq!(sale.state(), sale::SaleState::Failed);
    sale.refund(&vec![&s.e, s.alice.clone(), s.bob.clone()]);
    assert_eq!(s.usdc.balance(&s.alice), WALLET);
    assert_eq!(s.usdc.balance(&s.bob), WALLET);
    assert_eq!(s.usdc.balance(&sale_id), 0);
    assert_eq!(s.used(&s.alice), 0);
    assert_eq!(s.used(&s.bob), 0);

    // No token ever left the sale.
    assert_eq!(token.balance(&sale_id), SUPPLY);
    assert_eq!(token.balance(&s.alice), 0);
    assert_eq!(token.balance(&s.bob), 0);
}
