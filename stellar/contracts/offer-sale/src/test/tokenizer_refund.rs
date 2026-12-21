//! The tokenizer refund: the owner undoes chosen purchases of one
//! investor, whole, by receipt number, while the offering is Active or
//! Closing, whatever their cooling-off windows.
use soroban_sdk::{vec, Vec};

use super::{err, setup, setup_preparing, Setup, PRICE, SUCCESS_TOKENS, SUPPLY};
use crate::{OfferSaleError, SaleState, MAX_PURCHASES};

/// Alice bought 300 then 500 and asks for the first back: 300 goes to her
/// wallet, the second purchase stays as it was.
#[test]
fn the_chosen_purchase_comes_back_and_the_other_stays() {
    let s = setup();
    let first = s.buy(&s.alice, 300);
    let second = s.buy(&s.alice, 500);
    s.client
        .refund_purchases(&s.alice, &vec![&s.e, first], &s.owner);
    assert_eq!(s.usdc.balance(&s.alice), (SUPPLY - 500) * PRICE);
    assert_eq!(s.usdc.balance(&s.owner), 0);
    let reservation = s.client.reservation(&s.alice).unwrap();
    assert_eq!((reservation.tokens, reservation.paid), (500, 500 * PRICE));
    assert!(!reservation.purchases.contains_key(first));
    assert!(reservation.purchases.contains_key(second));
    assert!(s.allowlist.receipt(&s.id, &s.alice, &first).is_none());
    assert!(s.allowlist.receipt(&s.id, &s.alice, &second).is_some());
    assert_eq!(s.allowlist.remaining(&s.alice), (SUPPLY - 500) * PRICE);
    let accounting = s.client.accounting();
    assert_eq!(
        (accounting.sold_tokens, accounting.raised),
        (500, 500 * PRICE)
    );
}

/// No window applies: a purchase long past its cooling-off, which the
/// investor can no longer undo, still comes back at the owner's call.
#[test]
fn a_purchase_past_its_window_comes_back() {
    let s = setup();
    let receipt = s.buy(&s.alice, 10);
    s.past_cooling_off();
    assert_eq!(
        err(s.client.try_cooling_off_refund(&s.alice)),
        OfferSaleError::CoolingOffClosed.into()
    );
    s.client
        .refund_purchases(&s.alice, &vec![&s.e, receipt], &s.owner);
    assert_eq!(s.usdc.balance(&s.alice), SUPPLY * PRICE);
    assert!(s.client.reservation(&s.alice).is_none());
}

#[test]
fn several_purchases_in_one_call_and_the_last_ends_the_reservation() {
    let s = setup();
    let first = s.buy(&s.alice, 10);
    let second = s.buy(&s.alice, 5);
    let third = s.buy(&s.alice, 1);
    s.client
        .refund_purchases(&s.alice, &vec![&s.e, third, first], &s.owner);
    assert_eq!(s.client.reservation(&s.alice).unwrap().tokens, 5);
    s.client
        .refund_purchases(&s.alice, &vec![&s.e, second], &s.owner);
    assert!(s.client.reservation(&s.alice).is_none());
    assert_eq!(s.usdc.balance(&s.alice), SUPPLY * PRICE);
    assert_eq!(s.allowlist.remaining(&s.alice), SUPPLY * PRICE);
    assert_eq!(s.client.accounting().sold_tokens, 0);
}

/// A receipt the reservation does not hold, or one named twice, fails
/// the whole call: nothing moves. Numbers count per investor, so one that
/// only bob holds is simply unknown to alice; the sale cannot tell whose
/// a number was meant to be, and the caller names investor and receipts
/// together.
#[test]
fn an_unknown_or_repeated_receipt_fails_the_whole_call() {
    let s = setup();
    let first = s.buy(&s.alice, 10);
    let second = s.buy(&s.alice, 5);
    s.buy(&s.bob, 1);
    s.buy(&s.bob, 1);
    let bobs_third = s.buy(&s.bob, 1);
    for receipts in [
        vec![&s.e, first, 99],
        vec![&s.e, first, bobs_third],
        vec![&s.e, first, second, first],
    ] {
        assert_eq!(
            err(s.client.try_refund_purchases(&s.alice, &receipts, &s.owner)),
            OfferSaleError::UnknownReceipt.into()
        );
    }
    assert_eq!(s.client.reservation(&s.alice).unwrap().tokens, 15);
    assert_eq!(s.usdc.balance(&s.alice), (SUPPLY - 15) * PRICE);
    assert_eq!(s.client.accounting().sold_tokens, 18);
}

#[test]
fn the_list_takes_one_to_twenty_receipts() {
    let s = setup();
    let mut all = Vec::new(&s.e);
    for _ in 0..MAX_PURCHASES {
        all.push_back(s.buy(&s.alice, 1));
    }
    assert_eq!(
        err(s
            .client
            .try_refund_purchases(&s.alice, &Vec::new(&s.e), &s.owner)),
        OfferSaleError::BatchTooLarge.into()
    );
    let mut over = all.clone();
    over.push_back(99);
    assert_eq!(
        err(s.client.try_refund_purchases(&s.alice, &over, &s.owner)),
        OfferSaleError::BatchTooLarge.into()
    );
    s.client.refund_purchases(&s.alice, &all, &s.owner);
    assert!(s.client.reservation(&s.alice).is_none());
    assert_eq!(s.usdc.balance(&s.alice), SUPPLY * PRICE);
}

#[test]
fn an_investor_with_nothing_reserved_fails() {
    let s = setup();
    assert_eq!(
        err(s
            .client
            .try_refund_purchases(&s.alice, &vec![&s.e, 0], &s.owner)),
        OfferSaleError::NothingReserved.into()
    );
}

/// Not the platform, not the hot key, and not the investor either: their
/// own way out is cooling-off.
#[test]
fn only_the_owner_refunds_purchases() {
    let s = setup();
    let receipt = s.buy(&s.alice, 10);
    for caller in [&s.platform, &s.hot_key, &s.alice] {
        assert_eq!(
            err(s
                .client
                .try_refund_purchases(&s.alice, &vec![&s.e, receipt], caller)),
            OfferSaleError::NotOwner.into()
        );
    }
    assert_eq!(s.client.reservation(&s.alice).unwrap().tokens, 10);
}

#[test]
fn before_activation_and_once_decided_it_fails_with_not_open() {
    let refused = |s: &Setup| {
        let r = s
            .client
            .try_refund_purchases(&s.alice, &vec![&s.e, 0], &s.owner);
        assert_eq!(err(r), OfferSaleError::NotOpen.into());
    };
    refused(&setup_preparing());
    let s = setup();
    s.successful();
    refused(&s);
    assert_eq!(
        s.client.reservation(&s.alice).unwrap().tokens,
        SUCCESS_TOKENS
    );
    let s = setup();
    s.failed();
    refused(&s);
}

/// In Closing with the windows over, until `finalize` lands: a refund that
/// keeps the minimum leaves the offering in Closing, ready to finalize at
/// the time already announced.
#[test]
fn in_closing_above_the_minimum_the_offering_stays_closing() {
    let s = setup();
    s.buy(&s.alice, SUCCESS_TOKENS);
    let receipt = s.buy(&s.bob, 50);
    s.client.close(&s.owner);
    let finalizable_at = s.client.finalizable_at();
    s.past_cooling_off();
    s.client
        .refund_purchases(&s.bob, &vec![&s.e, receipt], &s.owner);
    assert_eq!(s.client.state(), SaleState::Closing);
    assert_eq!(s.client.finalizable_at(), finalizable_at);
    assert_eq!(s.usdc.balance(&s.bob), SUPPLY * PRICE);
    s.client.finalize();
    assert_eq!(s.client.state(), SaleState::Successful);
}

/// Closing always holds the minimum: one token under it and buying opens
/// again, as with a cooling-off refund.
#[test]
fn in_closing_below_the_minimum_the_offering_reopens() {
    let s = setup();
    s.buy(&s.alice, SUCCESS_TOKENS - 1);
    let receipt = s.buy(&s.bob, 1);
    s.client.close(&s.owner);
    s.past_cooling_off();
    s.client
        .refund_purchases(&s.bob, &vec![&s.e, receipt], &s.owner);
    assert_eq!(s.client.state(), SaleState::Active);
    assert_eq!(
        err(s.client.try_finalize()),
        OfferSaleError::NotClosing.into()
    );
    s.buy(&s.bob, 1);
    s.client.close(&s.owner);
    assert_eq!(s.client.state(), SaleState::Closing);
}

/// A sold-out offering that loses a purchase keeps its minimum and stays
/// in Closing; the owner may reopen to sell the tokens that came back.
#[test]
fn a_refund_after_a_sell_out_leaves_tokens_the_owner_can_reopen_for() {
    let s = setup();
    s.buy(&s.alice, SUPPLY - 100);
    let receipt = s.buy(&s.bob, 100);
    assert_eq!(s.client.state(), SaleState::Closing);
    s.client
        .refund_purchases(&s.bob, &vec![&s.e, receipt], &s.owner);
    assert_eq!(s.client.state(), SaleState::Closing);
    s.client.reopen(&s.owner);
    s.buy(&s.bob, 100);
    assert_eq!(s.client.state(), SaleState::Closing);
}

#[test]
fn a_paused_sale_still_refunds_purchases() {
    let s = setup();
    let receipt = s.buy(&s.alice, 10);
    s.client.pause(&s.platform);
    s.client
        .refund_purchases(&s.alice, &vec![&s.e, receipt], &s.owner);
    assert_eq!(s.usdc.balance(&s.alice), SUPPLY * PRICE);
}

/// When the allowlist refuses the restore, the money still goes back.
#[test]
fn a_refused_restore_does_not_hold_the_money() {
    let s = setup();
    let receipt = s.buy(&s.alice, 10);
    let receipts = vec![&s.e, receipt];
    // Empty the allowlist's book for alice behind the sale's back.
    s.allowlist.restore(&s.alice, &receipts, &s.id);
    s.client.refund_purchases(&s.alice, &receipts, &s.owner);
    assert_eq!(s.usdc.balance(&s.alice), SUPPLY * PRICE);
    assert!(s.client.reservation(&s.alice).is_none());
    let accounting = s.client.accounting();
    assert_eq!((accounting.sold_tokens, accounting.raised), (0, 0));
}

/// The three refunds compose on one reservation: after the owner undoes
/// the middle purchase, the failed-offering refund pays the two left and
/// gives back only their receipts.
#[test]
fn the_failed_refund_after_a_tokenizer_refund_pays_only_what_is_left() {
    let s = setup();
    s.buy(&s.alice, 10);
    let middle = s.buy(&s.alice, 5);
    s.buy(&s.alice, 1);
    s.client
        .refund_purchases(&s.alice, &vec![&s.e, middle], &s.owner);
    assert_eq!(s.usdc.balance(&s.alice), (SUPPLY - 11) * PRICE);
    s.client.cancel(&s.owner);
    s.client.refund(&s.investors(&[&s.alice]));
    assert_eq!(s.usdc.balance(&s.alice), SUPPLY * PRICE);
    assert_eq!(s.usdc.balance(&s.id), 0);
    assert_eq!(s.allowlist.remaining(&s.alice), SUPPLY * PRICE);
    let accounting = s.client.accounting();
    assert_eq!((accounting.sold_tokens, accounting.raised), (0, 0));
}

/// A purchase charged to September, undone in November, gives September's
/// room back: the allowlist checks no window either.
#[test]
fn a_refund_months_later_restores_the_month_charged() {
    use soroban_sdk::testutils::Ledger as _;
    let s = setup();
    s.e.ledger().set_timestamp(super::T0 - 17 * 86_400);
    let receipt = s.buy(&s.alice, 10);
    let september = s.allowlist.current_period();
    s.advance(45 * 86_400);
    assert_eq!(s.allowlist.current_period(), september + 2);
    s.client
        .refund_purchases(&s.alice, &vec![&s.e, receipt], &s.owner);
    assert_eq!(s.allowlist.usage(&s.alice, &september), 0);
}
