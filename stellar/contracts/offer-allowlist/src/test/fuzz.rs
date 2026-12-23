//! Input-property fuzz tests. The period math is checked for any timestamp
//! against a calendar walked one year and one month at a time, which shares
//! nothing with Hinnant's algorithm. The contract is checked through its
//! client with random allocations, usages and amounts: a purchase passes
//! exactly when it fits the room, usage never exceeds the cap it was taken
//! under, and a refund puts usage and the receipt book back as they were.
//!
//! The checks are plain functions, so a cargo-fuzz target could call them
//! with its own inputs; the `proptest!` blocks only generate arguments.
extern crate std;

use proptest::prelude::*;
use soroban_sdk::testutils::{EnvTestConfig, Ledger as _};
use soroban_sdk::Env;
use std::vec::Vec as StdVec;

use super::{err, setup_in, timestamp, Setup};
use crate::period::from_timestamp;
use crate::OfferAllowlistError;

const SECONDS_PER_DAY: u64 = 86_400;

/// Last year the walking calendar is asked about. Its cost grows with the
/// year, and every 400-year cycle repeats the one before, so going further
/// adds time and no new cases.
const ORACLE_LAST_YEAR: u64 = 12_000;

fn is_leap(year: u64) -> bool {
    (year.is_multiple_of(4) && !year.is_multiple_of(100)) || year.is_multiple_of(400)
}

fn days_in_month(year: u64, month: u64) -> u64 {
    match month {
        2 if is_leap(year) => 29,
        2 => 28,
        4 | 6 | 9 | 11 => 30,
        _ => 31,
    }
}

/// UTC year, month (1–12) and day (1–31) of `timestamp`, found by walking
/// the calendar forward from 1970-01-01: whole years first, then months.
fn walk_calendar(timestamp: u64) -> (u64, u64, u64) {
    let mut days = timestamp / SECONDS_PER_DAY;
    let mut year = 1970;
    loop {
        let len = if is_leap(year) { 366 } else { 365 };
        if days < len {
            break;
        }
        days -= len;
        year += 1;
    }
    let mut month = 1;
    while days >= days_in_month(year, month) {
        days -= days_in_month(year, month);
        month += 1;
    }
    (year, month, days + 1)
}

/// An allowlist in an environment that writes no snapshot when dropped,
/// which would otherwise cost more than the case itself.
fn fuzz_setup<'a>() -> Setup<'a> {
    setup_in(Env::new_with_config(EnvTestConfig {
        capture_snapshot_at_drop: false,
    }))
}

/// First second after which the walking calendar is not consulted.
fn oracle_end() -> u64 {
    timestamp(ORACLE_LAST_YEAR + 1, 1, 1, 0, 0, 0)
}

/// First second with no period: the month after the last one a `u32` names
/// (April of year 357,913,941).
fn period_end() -> u64 {
    timestamp(357_913_941, 5, 1, 0, 0, 0)
}

/// A timestamp for the monotonic check. Uniform `u64`s almost never have a
/// period (the valid range is 0.06% of them), so most draws come from real
/// ledger times, the whole valid range and the seconds around its end.
fn instant() -> impl Strategy<Value = u64> {
    prop_oneof![
        3 => 0..oracle_end(),
        3 => 0..period_end(),
        2 => (period_end() - 3)..=(period_end() + 3),
        1 => any::<u64>(),
    ]
}

/// `from_timestamp` names the month the walking calendar puts `t` in, and
/// changes from `t - 1` exactly when `t` is the first second of a month.
fn check_period_matches_calendar(t: u64) {
    let (year, month, day) = walk_calendar(t);
    let expected = u32::try_from(year * 12 + month - 1).unwrap();
    assert_eq!(from_timestamp(t), Some(expected), "timestamp {t}");
    if t > 0 {
        let month_starts = day == 1 && t.is_multiple_of(SECONDS_PER_DAY);
        let before = from_timestamp(t - 1).unwrap();
        if month_starts {
            assert_eq!(before + 1, expected, "timestamp {t} starts a month");
        } else {
            assert_eq!(before, expected, "timestamp {t} is inside a month");
        }
    }
}

/// For any two timestamps, the later never has the smaller period, and once
/// a period stops fitting a `u32` it never fits again.
fn check_period_is_monotonic(a: u64, b: u64) {
    let (early, late) = if a <= b { (a, b) } else { (b, a) };
    match (from_timestamp(early), from_timestamp(late)) {
        (Some(p), Some(q)) => assert!(p <= q, "{early} -> {p}, {late} -> {q}"),
        (None, Some(q)) => panic!("{early} has no period but later {late} has {q}"),
        _ => {}
    }
}

/// The month starting at `year`-`month`-01 00:00:00 UTC is one period after
/// the second before it, and stays the same period through its last second.
fn check_month_boundary(year: u64, month: u64) {
    let start = timestamp(year, month, 1, 0, 0, 0);
    let last = start + days_in_month(year, month) * SECONDS_PER_DAY - 1;
    let expected = u32::try_from(year * 12 + month - 1).unwrap();
    assert_eq!(from_timestamp(start), Some(expected));
    assert_eq!(from_timestamp(last), Some(expected));
    // 1970-01 starts at zero: no second before it.
    if let Some(before) = start.checked_sub(1) {
        assert_eq!(from_timestamp(before), Some(expected - 1));
    }
    assert_eq!(from_timestamp(last + 1), Some(expected + 1));
}

/// The contract's `current_period` at ledger time `t` is the walking
/// calendar's month.
fn check_current_period(s: &Setup, t: u64) {
    s.e.ledger().set_timestamp(t);
    let (year, month, _) = walk_calendar(t);
    assert_eq!(
        s.client.current_period(),
        u32::try_from(year * 12 + month - 1).unwrap()
    );
}

/// One `consume` from a known starting point. `prior` purchases are made
/// under cap `first_max` (those that do not fit are skipped, as the model
/// says they must fail), then the allocation is rewritten to `max` and
/// `enabled`, then `amount` is tried, or, when `near_room` is set, the room
/// left under `max` plus that offset, so the boundary itself is tried.
#[derive(Debug, Clone)]
struct ConsumeCase {
    first_max: i128,
    prior: StdVec<i128>,
    max: i128,
    enabled: bool,
    amount: i128,
    near_room: Option<i128>,
}

/// What the contract shows about alice in the current period.
#[derive(Debug, PartialEq)]
struct Snapshot {
    usage: i128,
    remaining: i128,
    next: Option<u32>,
    receipts: StdVec<(u32, i128, u32)>,
}

fn snapshot(s: &Setup) -> Snapshot {
    let period = s.client.current_period();
    let book = s.client.receipt_book(&s.sale, &s.alice);
    Snapshot {
        usage: s.client.usage(&s.alice, &period),
        remaining: s.client.remaining(&s.alice),
        next: book.as_ref().map(|b| b.next),
        receipts: book
            .map(|b| {
                b.receipts
                    .keys()
                    .iter()
                    .map(|n| {
                        let r = b.receipts.get(n).unwrap();
                        (n, r.amount, r.period)
                    })
                    .collect()
            })
            .unwrap_or_default(),
    }
}

/// Builds the starting point of `case` and returns alice's usage there.
fn prepare(s: &Setup, case: &ConsumeCase) -> i128 {
    s.allow(&s.alice, case.first_max);
    let mut used = 0;
    for amount in &case.prior {
        let fits = *amount > 0 && *amount <= case.first_max - used;
        let result = s.try_consume(&s.alice, amount);
        assert_eq!(
            result.is_ok(),
            fits,
            "prior purchase {amount} at usage {used}"
        );
        if fits {
            used += amount;
        }
    }
    s.client.set_allocations(
        &soroban_sdk::vec![&s.e, super::entry(&s.alice, case.max, case.enabled)],
        &s.hot_key,
    );
    used
}

/// `consume` passes exactly when the investor is enabled and the amount is
/// positive and fits `max − usage`; the error says which check failed. On
/// success usage grows by the amount and stays within the cap, and the new
/// receipt holds the amount; on failure nothing changes. `can_invest` and
/// `remaining` agree with the same rule, and `remaining` is never negative.
fn check_consume(s: &Setup, case: &ConsumeCase) {
    let used = prepare(s, case);
    let room = case.max - used;
    let amount = case
        .near_room
        .map_or(case.amount, |offset| room.saturating_add(offset));
    let fits = case.enabled && amount > 0 && amount <= room;

    assert_eq!(s.client.can_invest(&s.alice, &amount), fits);
    let remaining = if case.enabled { room.max(0) } else { 0 };
    assert_eq!(s.client.remaining(&s.alice), remaining);

    let before = snapshot(s);
    let result = s.try_consume(&s.alice, &amount);
    let after = snapshot(s);
    if fits {
        let number = result.unwrap().unwrap();
        assert_eq!(after.usage, used + amount);
        assert!(after.usage <= case.max);
        let receipt = s.receipt(&s.alice, number).unwrap();
        assert_eq!(receipt.amount, amount);
        assert_eq!(receipt.period, s.client.current_period());
    } else {
        let expected = if amount <= 0 {
            OfferAllowlistError::InvalidAmount
        } else if !case.enabled {
            OfferAllowlistError::InvestorNotEnabled
        } else {
            OfferAllowlistError::AllocationExceeded
        };
        assert_eq!(err(result), expected.into());
        assert_eq!(after, before);
    }
}

/// Consuming `amount` and then restoring that receipt leaves usage,
/// remaining and every other receipt as they were; the book's `next` has
/// moved on by one, because numbers are never reused, and the restored
/// number is gone for good (a second restore fails with `ReceiptNotFound`
/// and changes nothing). `refund_after`, if set, moves the ledger forward by
/// that many seconds before the restore, which must still give the amount
/// back to the purchase's own period and leave the new period's usage
/// alone. The case must be one whose `consume` passes.
fn check_consume_then_restore(s: &Setup, case: &ConsumeCase, refund_after: Option<u64>) {
    prepare(s, case);
    let before = snapshot(s);
    let period = s.client.current_period();
    let start = s.e.ledger().timestamp();
    let number = s.try_consume(&s.alice, &case.amount).unwrap().unwrap();
    let later_usage = refund_after.map(|later| {
        s.e.ledger().set_timestamp(start + later);
        let now = s.client.current_period();
        (now, s.client.usage(&s.alice, &now))
    });

    s.restore(&s.alice, &[number]);

    if let Some((now, usage)) = later_usage {
        if now != period {
            assert_eq!(s.client.usage(&s.alice, &now), usage);
        }
        assert_eq!(s.client.usage(&s.alice, &period), before.usage);
        s.e.ledger().set_timestamp(start);
    }
    let after = snapshot(s);
    assert_eq!(after.usage, before.usage);
    assert_eq!(after.remaining, before.remaining);
    assert_eq!(after.receipts, before.receipts);
    assert_eq!(after.next, Some(before.next.unwrap_or(0) + 1));

    let again = s.try_restore(&s.alice, &[number]);
    assert_eq!(err(again), OfferAllowlistError::ReceiptNotFound.into());
    assert_eq!(snapshot(s), after);
}

/// Several purchases in one month, then a refund of any subset of them:
/// each purchase passes exactly when it fits what is left of the cap, and is
/// otherwise refused with the reason, usage never exceeds the cap after any
/// purchase, and after the refund it is the sum of the receipts still live.
fn check_partial_refund(s: &Setup, max: i128, amounts: &[i128], refund: &[bool]) {
    s.allow(&s.alice, max);
    let period = s.client.current_period();
    let mut bought = StdVec::new();
    let mut used = 0;
    for amount in amounts {
        let result = s.try_consume(&s.alice, amount);
        if *amount <= 0 {
            assert_eq!(err(result), OfferAllowlistError::InvalidAmount.into());
        } else if *amount > max - used {
            assert_eq!(err(result), OfferAllowlistError::AllocationExceeded.into());
        } else {
            bought.push((result.unwrap().unwrap(), *amount));
            used += amount;
        }
        assert_eq!(s.client.usage(&s.alice, &period), used);
        assert!(used <= max);
    }
    let (gone, kept): (StdVec<_>, StdVec<_>) = bought
        .iter()
        .enumerate()
        .partition(|(i, _)| refund.get(*i).copied().unwrap_or(false));
    let numbers: StdVec<u32> = gone.iter().map(|(_, (n, _))| *n).collect();
    if !numbers.is_empty() {
        s.restore(&s.alice, &numbers);
    }
    let live: i128 = kept.iter().map(|(_, (_, a))| *a).sum();
    assert_eq!(s.client.usage(&s.alice, &period), live);
    for (_, (n, _)) in &gone {
        assert_eq!(s.receipt(&s.alice, *n), None);
    }
    for (_, (n, a)) in &kept {
        assert_eq!(s.receipt(&s.alice, *n).unwrap().amount, *a);
    }
}

/// Caps up to a trillion USDC in stroops, plus the extremes.
fn cap() -> impl Strategy<Value = i128> {
    prop_oneof![
        8 => 0i128..=10_000_000_000_000_000_000,
        1 => Just(0i128),
        1 => Just(i128::MAX),
    ]
}

/// Amounts mostly near the caps, sometimes zero, negative or huge.
fn amount() -> impl Strategy<Value = i128> {
    prop_oneof![
        8 => 1i128..=10_000_000_000_000_000_000,
        1 => -10i128..=0,
        1 => prop_oneof![Just(i128::MAX), Just(i128::MIN)],
    ]
}

/// The amount a `consume_case` tries: a free one, or one at the room's
/// edge (one below, exactly, one above), or the smallest ones, 1 and 0.
fn tried_amount() -> impl Strategy<Value = (i128, Option<i128>)> {
    prop_oneof![
        4 => amount().prop_map(|amount| (amount, None)),
        2 => Just((0, Some(-1))),
        2 => Just((0, Some(0))),
        2 => Just((0, Some(1))),
        1 => Just((1, None)),
        1 => Just((0, None)),
    ]
}

fn consume_case() -> impl Strategy<Value = ConsumeCase> {
    (
        cap(),
        prop::collection::vec(amount(), 0..=3),
        cap(),
        any::<bool>(),
        tried_amount(),
    )
        .prop_map(
            |(first_max, prior, max, enabled, (amount, near_room))| ConsumeCase {
                first_max,
                prior,
                max,
                enabled,
                amount,
                near_room,
            },
        )
}

/// A case whose `consume` passes: the prior purchases all fit the first
/// cap, the investor is enabled, and the new cap leaves room for the amount
/// (sometimes exactly, sometimes up to `i128::MAX`).
fn passing_consume_case() -> impl Strategy<Value = ConsumeCase> {
    let positive = || 1i128..=10_000_000_000_000_000_000;
    let slack = || {
        prop_oneof![
            8 => 0i128..=10_000_000_000_000_000_000,
            1 => Just(0i128),
            1 => Just(i128::MAX),
        ]
    };
    (
        prop::collection::vec(positive(), 0..=3),
        slack(),
        positive(),
        slack(),
    )
        .prop_map(|(prior, first_slack, amount, slack)| {
            let used: i128 = prior.iter().sum();
            ConsumeCase {
                first_max: used.saturating_add(first_slack),
                prior,
                max: (used + amount).saturating_add(slack),
                enabled: true,
                amount,
                near_room: None,
            }
        })
}

/// The first month, 1970-01, starts at second zero; the boundary check
/// skips the second before it and keeps the rest.
#[test]
fn the_first_month_starts_at_zero() {
    check_month_boundary(1970, 1);
}

proptest! {
    #[test]
    fn the_period_of_any_timestamp_is_its_calendar_month(t in 0..oracle_end()) {
        check_period_matches_calendar(t);
    }

    #[test]
    fn the_period_of_a_second_near_a_month_start_is_its_calendar_month(
        year in 1970u64..=ORACLE_LAST_YEAR,
        month in 1u64..=12,
        offset in -2i64..=2,
    ) {
        let start = timestamp(year, month, 1, 0, 0, 0);
        if let Some(t) = start.checked_add_signed(offset) {
            check_period_matches_calendar(t);
        }
    }

    #[test]
    fn the_period_never_goes_backwards(a in instant(), b in instant()) {
        check_period_is_monotonic(a, b);
    }

    #[test]
    fn the_period_changes_exactly_at_utc_month_boundaries(
        year in 1970u64..=357_913_940,
        month in 1u64..=12,
    ) {
        check_month_boundary(year, month);
    }

    #[test]
    fn current_period_follows_any_ledger_time(t in 0..oracle_end()) {
        check_current_period(&fuzz_setup(), t);
    }

    #[test]
    fn consume_passes_exactly_when_the_amount_fits_the_room(case in consume_case()) {
        check_consume(&fuzz_setup(), &case);
    }

    #[test]
    fn consume_then_restore_returns_to_the_starting_state(case in passing_consume_case()) {
        check_consume_then_restore(&fuzz_setup(), &case, None);
    }

    #[test]
    fn a_refund_in_a_later_month_goes_back_to_the_purchase_month(
        case in passing_consume_case(),
        later in 0u64..(400 * SECONDS_PER_DAY),
    ) {
        check_consume_then_restore(&fuzz_setup(), &case, Some(later));
    }

    #[test]
    fn usage_after_a_partial_refund_is_the_sum_of_live_receipts(
        max in cap(),
        amounts in prop::collection::vec(amount(), 1..=7),
        refund in prop::collection::vec(any::<bool>(), 8),
    ) {
        check_partial_refund(&fuzz_setup(), max, &amounts, &refund);
    }
}
