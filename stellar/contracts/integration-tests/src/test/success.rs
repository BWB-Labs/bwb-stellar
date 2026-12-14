//! An offering that succeeds, then pays its investors a return twice: by
//! push through `offer-distributor`, and by pull through
//! `offer-holdings-distributor`, on the tokens released.
use soroban_sdk::{vec, BytesN};

use super::*;

#[test]
fn an_offering_sells_succeeds_releases_and_pays_returns_by_push_and_by_pull() {
    let s = setup();
    let offering = s.create_offering();
    let (sale, token) = (&offering.sale, &offering.token);
    let sale_id = sale.address.clone();
    assert_eq!(sale.state(), sale::SaleState::Active);
    assert_eq!(token.balance(&sale_id), SUPPLY);

    // Three investors buy 900 tokens.
    s.buy(&offering, &s.alice, 500);
    s.buy(&offering, &s.bob, 300);
    s.advance(HOUR);
    s.buy(&offering, &s.carol, 100);
    let last_purchase = s.now();
    assert_eq!(s.usdc.balance(&sale_id), 900 * PRICE);
    assert_eq!(s.usdc.balance(&s.alice), WALLET - 500 * PRICE);
    assert_eq!(s.used(&s.carol), 100 * PRICE);

    // Carol changes her mind inside her window and gets all her money back.
    s.advance(DAY);
    sale.cooling_off_refund(&s.carol);
    assert_eq!(s.usdc.balance(&s.carol), WALLET);
    assert_eq!(s.used(&s.carol), 0);
    assert_eq!(sale.reservation(&s.carol), None);
    assert_eq!(s.usdc.balance(&sale_id), 800 * PRICE);
    let accounting = sale.accounting();
    assert_eq!(accounting.sold_tokens, 800);
    assert_eq!(accounting.raised, 800 * PRICE);

    // 800 is above the 750 minimum: the treasury closes.
    sale.close(&s.treasury);
    assert_eq!(sale.state(), sale::SaleState::Closing);

    // Finalize waits for the window of the latest purchase, Carol's.
    let finalizable_at = last_purchase + COOLING_OFF + 1;
    assert_eq!(sale.finalizable_at(), finalizable_at);
    assert_eq!(err(sale.try_finalize()), code(6214));
    assert_eq!(sale.state(), sale::SaleState::Closing);
    s.advance(finalizable_at - 1 - s.now());
    assert_eq!(err(sale.try_finalize()), code(6214));

    // One second later anyone finalizes; the 200 unsold tokens burn.
    s.advance(1);
    sale.finalize();
    assert_eq!(sale.state(), sale::SaleState::Successful);
    assert_eq!(token.total_supply(), 800);
    assert_eq!(token.balance(&sale_id), 800);

    // Release delivers the reserved tokens.
    sale.release(&vec![&s.e, s.alice.clone(), s.bob.clone()]);
    assert_eq!(token.balance(&s.alice), 500);
    assert_eq!(token.balance(&s.bob), 300);
    assert_eq!(token.balance(&sale_id), 0);
    assert_eq!(sale.accounting().released_tokens, 800);

    // The treasury takes the money raised.
    assert_eq!(sale.withdrawable(), 800 * PRICE);
    sale.withdraw_payment(
        &vec![
            &s.e,
            sale::Payout {
                recipient: s.treasury.clone(),
                amount: 800 * PRICE,
            },
        ],
        &s.treasury,
    );
    assert_eq!(s.usdc.balance(&s.treasury), 800 * PRICE);
    assert_eq!(s.usdc.balance(&sale_id), 0);
    assert_eq!(sale.withdrawable(), 0);

    // Push: the treasury pays a return of 1 USDC per token from its own
    // account, in one distribution.
    let push = distributor::Client::new(
        &s.e,
        &s.distributors.create(&s.salt(2), &s.treasury, &s.hot_key),
    );
    let id = BytesN::from_array(&s.e, &[7; 32]);
    push.distribute(
        &id,
        &s.usdc.address,
        &vec![
            &s.e,
            distributor::Payout {
                recipient: s.alice.clone(),
                amount: 500 * USDC,
            },
            distributor::Payout {
                recipient: s.bob.clone(),
                amount: 300 * USDC,
            },
        ],
        &s.treasury,
    );
    assert!(push.is_paid(&id));
    assert_eq!(s.usdc.balance(&s.alice), WALLET - 500 * PRICE + 500 * USDC);
    assert_eq!(s.usdc.balance(&s.bob), WALLET - 300 * PRICE + 300 * USDC);
    assert_eq!(s.usdc.balance(&s.treasury), 800 * PRICE - 800 * USDC);
    assert_eq!(s.usdc.balance(&push.address), 0);

    // Pull: the treasury deposits 2 USDC per token and each holder's share
    // follows its balance.
    let pull = holdings::Client::new(
        &s.e,
        &s.holdings_distributors
            .create(&s.salt(3), &s.treasury, &token.address, &s.hot_key),
    );
    pull.deposit(&(1_600 * USDC), &s.treasury);
    assert_eq!(s.usdc.balance(&pull.address), 1_600 * USDC);
    assert_eq!(pull.claimable(&s.alice), 1_000 * USDC);
    assert_eq!(pull.claimable(&s.bob), 600 * USDC);
    pull.claim(&vec![&s.e, s.alice.clone(), s.bob.clone()]);
    assert_eq!(
        s.usdc.balance(&s.alice),
        WALLET - 500 * PRICE + 500 * USDC + 1_000 * USDC
    );
    assert_eq!(
        s.usdc.balance(&s.bob),
        WALLET - 300 * PRICE + 300 * USDC + 600 * USDC
    );
    assert_eq!(s.usdc.balance(&pull.address), 0);
    assert_eq!(s.usdc.balance(&s.treasury), 800 * PRICE - 2_400 * USDC);

    // A second claim pays nothing more.
    pull.claim(&vec![&s.e, s.alice.clone(), s.bob.clone()]);
    assert_eq!(pull.claimable(&s.alice), 0);
    assert_eq!(pull.credited(&s.alice), 1_000 * USDC);
}
