# offer-sale

- **What it does.** Runs the escrow and lifecycle of one offering. It holds the offering's whole token supply, minted to it by the token, and the investors' money. An investor buys with the payment asset and gets a reservation: tokens held for them, purchase by purchase. Buying stops when the tokenizer closes, which it may only do with the minimum sold, or when the last token sells; the offering waits in Closing until every purchase's cooling-off window has run out; then anyone finalizes it into Successful. Until then the tokenizer may also undo chosen purchases of an investor, whatever their windows (the tokenizer refund). An offering that cannot succeed is cancelled by the tokenizer instead. After success, tokens are released and the tokenizer withdraws; after cancellation, everyone is refunded.
- **Scope.** One instance per offering, deployed at an address computed from the deployer and the offering identifier, where the token already minted the supply.
- **Who uses it.** Investors call `buy` and `cooling_off_refund`. The tokenizer's treasury (the owner) closes, reopens and cancels, refunds chosen purchases, withdraws, pauses and unpauses. Anyone, in practice the backend, activates, finalizes, and runs `release` and `refund` in batches. The platform multisig pauses and upgrades.
- **Where it comes from.** A port of Base's `OfferTokenSale` with the moment of truth moved: Base declares an offering Successful while investors can still undo purchases, and patches the consequences by hand (the audits' SCAN-01 and NF-04, and a success that can stop being true). Here success is declared only once nothing can be undone, so those three cannot occur. Cooling-off is per purchase, the unsold tokens are burned, and the sale has a pause.

**Delivered in L4 (interface v1.0).** Testnet deployment: [`deployments/testnet.json`](../deployments/testnet.json), offering `t1-demo-4`. The cross-cutting rules are in [interface.md](interface.md).

## States

```mermaid
stateDiagram-v2
  [*] --> Preparing
  Preparing --> Active: activate (anyone)
  Active --> Closing: close (owner, minimum sold), or the purchase that sells out
  Closing --> Active: reopen (owner), or a refund below the minimum
  Closing --> Successful: finalize (anyone), after the last window
  Active --> Failed: cancel (owner)
  Closing --> Failed: cancel (owner), until finalize lands
  note right of Active : buy, cooling_off_refund, refund_purchases
  note right of Closing : cooling_off_refund, refund_purchases
  note right of Successful : release, withdraw_payment
  note right of Failed : refund, withdraw_tokens
```

Every transition emits `state_changed`. The only step back is Closing → Active: by the owner's `reopen`, or by itself when a cooling-off or tokenizer refund leaves the offering below its minimum. **Closing always holds the minimum**: the owner may only close with it sold, a sell-out is 100%, and a refund that drops below it reopens buying. So `finalize` always leads to Successful, and Failed comes only from the owner's `cancel`.

**Why Closing.** Each purchase gives its investor a window (5 days in BWB's offerings) to undo it. Base calls the offering Successful the moment the owner finalizes, while windows are still open, so release has to wait per investor, withdrawals have to be capped, and a refund after finalize can leave an offering below its minimum and still Successful. Here `finalize` is refused until `now > last purchase + cooling_off_secs`, so in Successful no refund is possible: release is immediate and open to anyone, the owner withdraws freely, and the burn of the unsold tokens is exact. The price is the same as under the capped alternative: the tokenizer and the issuer are paid `cooling_off_secs` after the last purchase. A cooling-off refund during Closing that drops the offering below its minimum puts it back to Active, so buying resumes while there is still time to sell; a refund that keeps it at or above the minimum leaves it in Closing. Agreed with the team on 2026-10-22. It also means nobody can fail an offering by submitting `finalize` the ledger after a last-second refund. `close` is for an offering that will succeed if nobody withdraws: it is refused below the minimum (6228), and an offering that cannot succeed is cancelled. `cancel` stays possible in Closing until `finalize` lands, even after the last window: it is the way out when `finalize` cannot pass, so the owner can back out of an offering that met its minimum until then; the backend submits `finalize` at `finalizable_at()`. Decided in the third L4 audit review (2026-10-26). An offering that never reaches its minimum stays Active until the owner cancels; a fundraising deadline, after which nothing reopens and anyone can end it, is planned separately (#43). One gap remains until the deadline: the investor whose refund decides the minimum can, at the last second of their window, refund, which reopens buying, buy again, and so restart the wait each time the owner closes, at no cost, since their allowlist room comes back with the refund. The remaining decisions for the team are in [interface 11](interface.md#11-open-points).

## Powers

Three powers, each a stored address fixed at construction with no setter, as on the token (ADR 0005). Changing a holder takes an upgrade; a treasury rotates its officers without changing its address.

| Power | Held by | Can |
|---|---|---|
| `owner` | Tokenizer's treasury | `close`, `reopen`, `cancel`, `withdraw_payment`, `withdraw_tokens`, `pause`, `unpause` |
| `pauser` | Platform multisig | `pause` only, never `unpause` |
| `upgrader` | Platform multisig | `upgrade`. The trust root: a code swap can do anything |

A signed but wrong caller fails with the power's own code (6222–6224); a missing signature fails as `Error(Auth, InvalidAction)`. The contract doesn't know which party is which; the deploy passes the accounts.

## Constructor

`__constructor(power_holders, contracts, config)`, three structs so the CLI names every field:

| Argument | Meaning |
|---|---|
| `power_holders` | `{owner, pauser, upgrader}` |
| `contracts` | `{token, payment_asset, allowlist}`: the offering's `offer-token`, the SEP-41 asset investors pay with (USDC in production), the global `offer-allowlist` |
| `config.price` | Base units of the payment asset per token. Positive. |
| `config.cooling_off_secs` | The window of each purchase, in seconds. At least 86,400 (one day), as Base's factory enforced, and at most 31,536,000 (one year, `MAX_COOLING_OFF_SECS`), so the window arithmetic can never overflow; BWB's offerings use 5 days. |
| `config.min_success_percent` | Share of the supply that must be sold for the offering to succeed, 10 to 100; 75 in BWB's offerings. |

Arguments outside the limits fail with 6216. There is no hard cap: with a fixed price and a fixed supply the most an offering can raise is `supply × price`, which is what Base's factory set the hard cap to. The construction emits `configured`.

## Reservation

One persistent entry per investor with something reserved:

| Field | Meaning |
|---|---|
| `schema` | Struct version, 1 |
| `tokens`, `paid` | The investor's totals across live purchases |
| `purchases` | Each live purchase under its allowlist receipt number: `{tokens, paid, at}`, `at` the ledger time of the purchase |

A purchase leaves the reservation on cooling-off, release or refund; the entry is removed once nothing is left. **An investor holds at most 20 live purchases per offering** (`MAX_PURCHASES`, 6220): a failed offering refunds the investor whole, one `allocation_restored` (292 B) per purchase, so the cap keeps one investor's refund far inside a transaction's 16 KB of events, and it equals the allowlist's `restore` limit, so a cooling-off refund never needs more than one call there. The allowlist's own cap of 100 receipts stays as the outer bound.

## Accounting

| Field | Meaning |
|---|---|
| `supply` | The token's supply when the offering was activated: the tokens for sale. 0 before. |
| `sold_tokens` | Tokens sold: reserved or released, net of refunds. The success check compares it with `supply`. |
| `raised` | Payment received, net of refunds. Withdrawals don't reduce it. |
| `released_tokens` | Tokens delivered by `release` |
| `withdrawn` | Payment taken by `withdraw_payment`. `withdrawable = raised − withdrawn` in Successful. |

Success means `sold_tokens × 100 ≥ supply × min_success_percent`. It holds whenever the offering is in Closing: `close` requires it, a sell-out is 100%, and a cooling-off or tokenizer refund that drops below it reopens buying. `finalize` checks it once more, as a guard.

## Calls

Every write that names its acting account takes it as the **last** argument (`caller`, or `operator` on `upgrade`), as the token's calls do, and requires its signature before checking the power. `buy` and `cooling_off_refund` take the investor, who authorizes. The open calls (`activate`, `finalize`, `release`, `refund`) take no account and need no authorization at all: the sale contract's own transfers, burn and allowlist calls are authorized by it as the direct caller, with no entry.

| Call | Authorized by | State | Effect |
|---|---|---|---|
| `activate()` | anyone | Preparing (6200) | Checks the token names this sale contract as its initial holder (6227; a token older than `offer-token` 0.2.0 has none), that the sale contract holds the token's whole supply (6204), at most `MAX_SUPPLY` = `i128::MAX / 100` so the minimum check cannot overflow (6216), and `sale` on the allowlist (6219), keeps the supply as the tokens for sale, moves to Active. Runs after the token's deploy and the role grant. Emits `state_changed`, `activated`. |
| `buy(investor, amount)` | `investor` | Active (6201), not paused (1000) | `amount` must be positive (6205) and buy no more than the tokens left (6207); the investor may hold at most 20 live purchases here (6220). Pulls `amount` of the payment asset, measures what arrived, which must be positive (6209) and an exact multiple of the price (6206), and reserves `arrived / price` tokens, again within the tokens left (6207), so an asset that credits more than it was asked for cannot reserve past the supply. Uses that much allowlist room (`consume`; 6100, 6101, 6107 surface) and keeps the purchase under the receipt number, which must be new to the reservation (6229; only an allowlist fault could repeat one). The purchase that sells the last token closes buying. Emits `purchased`; `closed` and `state_changed` on a sell-out. |
| `close(caller)` | owner | Active (6201) | Stops buying: → Closing. Only with the minimum sold (6228); an offering that cannot succeed is cancelled instead. Emits `closed` (reason `owner`, with `finalizable_at`), `state_changed`. |
| `reopen(caller)` | owner | Closing (6221) | Opens buying again: → Active, at the owner's decision, to sell the tokens left. Refused once everything is sold (6207): nothing could be bought and nothing would close it again. Emits `state_changed`, `reopened` (reason `owner`). |
| `cancel(caller)` | owner | Active or Closing (6225) | → Failed, at the owner's decision; everyone is then refunded. It stays possible in Closing until `finalize` lands, also after the last window and while a paused token holds `finalize` back (it does while unsold tokens remain to burn): it is the way out when `finalize` cannot pass. So the owner can back out of an offering that met its minimum until then; the backend submits `finalize` at `finalizable_at()`. Emits `state_changed`, `cancelled`. |
| `finalize()` | anyone | Closing (6221) | Refused while any window is open: `now ≤ last purchase + cooling_off_secs` (6214). Moves to Successful: the sale contract must still hold every sold token (6217; `xfer_admin` can move them) and burns the rest. Closing always holds the minimum, so its check (6228) can only fail on a bug. It cannot pass in two cases, both the tokenizer's to undo: sold tokens moved out (6217; `xfer_admin` sends them back) and a paused token while unsold tokens remain (1000 from the burn; the token admin unpauses); otherwise the owner cancels. Emits `finalized {burned}`, then `state_changed`. |
| `cooling_off_refund(investor)` | `investor` | Active or Closing (6225) | Returns every purchase whose window is still open (`now ≤ at + cooling_off_secs`), whole purchases only. No reservation (6213) or no purchase still open (6212) fails. The receipts go back to the allowlist in one `restore`, the payment goes back, the accounting falls; the reservation ends when nothing is left. If the allowlist refuses the restore, the payment still goes back and `restore_skipped` names the receipts left charged; the investor's exit does not depend on the allowlist, unless it aborts the whole transaction (a bug that exhausts the resources). In Closing, a refund that leaves the offering below its minimum moves it back to Active. Emits `restore_skipped` when the restore was refused, `refunded` (reason `cooling_off`); then `state_changed` and `reopened` (reason `below_minimum`) when it reopens. |
| `refund_purchases(investor, receipts, caller)` | owner | Active or Closing (6225) | The tokenizer refund: returns the purchases named by receipt number, whole, whether or not their windows are still open. 1 to 20 numbers (6215); no reservation fails (6213); a number the reservation does not hold, or one repeated in the list, fails the whole call (6230). The payment goes to the investor and to nobody else. The rest is as in `cooling_off_refund`: one `restore`, the accounting falls, the reservation ends when nothing is left, a refused restore does not hold the payment, and in Closing a refund that leaves the offering below its minimum moves it back to Active. It ends when `finalize` lands, so in a sold-out offering the tokenizer has the last purchase's window and no more. `finalizable_at` does not move. Not gated by the pause. Emits `restore_skipped` when the restore was refused, `refunded` (reason `owner`); then `state_changed` and `reopened` (reason `below_minimum`) when it reopens. |
| `release(investors)` | anyone | Successful (6202), not paused (1000) | At most 30 (6215). Each investor listed with a reservation gets their tokens; the reservation ends. An investor with nothing reserved, or listed twice, is skipped. A failed token transfer fails the whole call. Emits `released` per investor served. |
| `refund(investors)` | anyone | Failed (6203) | At most 16 investors (6215), and at most 48 event units: 2 per investor served plus 1 per live purchase, checked before any transfer (6215). Each investor listed with a reservation gets their payment back and the reservation's receipts restored by number, in one `restore` (at most 20, the allowlist's limit per call); the reservation ends. Only the reservation's own receipts go back, so the events always match the budget, and a receipt left charged by an earlier refused restore is never given back twice. An investor with nothing reserved, or listed twice, is skipped, and counts toward the unit budget only once. A restore the allowlist refuses does not stop the payment: `restore_skipped` names the receipts. A failed payment transfer fails the whole call. Emits `restore_skipped` when a restore was refused and `refunded` (reason `failed`) per investor served. |
| `withdraw_payment(payouts, caller)` | owner | Successful (6202), not paused (1000) | Pays every `{recipient, amount}`, at most 30 (6215); each positive (6205), never to the sale contract itself (6226), the total at most `raised − withdrawn` (6218, also when the sum would overflow). Emits `payment_withdrawn` per leg. |
| `withdraw_tokens(to, amount, caller)` | owner | Failed (6203), not paused (1000) | Sends tokens to `to`; `amount` positive (6205), within the balance (the token's 100). Emits `tokens_withdrawn`. |
| `pause(caller)` | owner or pauser | any | Blocks purchases, releases and withdrawals: `buy`, `release`, `withdraw_payment`, `withdraw_tokens`. Refunds (`cooling_off_refund`, `refund_purchases`, `refund`) and the decision (`close`, `reopen`, `cancel`, `finalize`) always work. A paused token holds `release`, `withdraw_tokens` and the burn inside `finalize` too; both levers belong to the tokenizer. Emits `paused`, `pause_changed`. Pausing a paused sale fails with 1000. |
| `unpause(caller)` | owner | any | Emits `unpaused`, `pause_changed`. Unpausing a live sale fails with 1001. |
| `upgrade(new_wasm_hash, operator)` | `operator` = upgrader | any | Replaces the code once the call succeeds (6224 for anyone else). Storage is kept; the constructor does not run again. No `migrate` in this version. |

Read functions, the backend's read path:

| Call | Returns |
|---|---|
| `state()` | `Preparing`, `Active`, `Closing`, `Successful` or `Failed` |
| `config()`, `powers()`, `contracts()` | The constructor's three structs |
| `accounting()` | The five accounting figures |
| `reservation(investor)` | The reservation, or void |
| `finalizable_at()` | The ledger time from which `finalize` passes its window check: `last purchase + cooling_off_secs + 1`. 0 before any purchase. The app's countdown. It counts from the latest purchase even when that purchase was refunded, so it never moves earlier. It only means something in Closing; elsewhere `finalize` fails on the state (6221). `closed` carries the same value. |
| `withdrawable()` | `raised − withdrawn` in Successful, else 0. The payout is computed from it. |
| `preview_tokens(amount)` | `amount / price`; fails on zero or less (6205) and on a non-multiple (6206) |
| `paused()`, `schema_version()` | OpenZeppelin's flag; 1, which stays until mainnet |

The reads extend nothing. The code version is in the WASM metadata as `binver` (SEP-46, SEP-49): `stellar contract info meta`.

**Batch rules.** `release` and `withdraw_payment` are bound by events: 30 investors emit 10,680 B (token `transfer` 168 B + `released` 188 B each), 30 legs 12,360 B (payment `transfer` 244 B + `payment_withdrawn` 168 B each), of a transaction's 16,384 B. `refund` carries one `allocation_restored` (292 B) per purchase on top of the payment `transfer` (244 B) and `refunded` (324 B plus 8 B per receipt it names), so it is bound in units of one 292 B event: an investor served costs 2, each live purchase 1, and a call may spend 48. The 8 B a purchase adds to the receipt list are not counted; the heaviest batch (two investors with 20 purchases, one with two) emits 14,304 B; the hard cap of 16 investors is the cheap pre-check. `refund_purchases` takes one investor's 1 to 20 receipts and emits about 6.6 KB at 20. Tests pin the sizes and measure full batches under the documented network limits (200 write entries, 400 footprint entries, [interface R7](interface.md#r7-network-limits)); a full refund writes about 66 entries, a full release 62. The backend sizes every batch by simulation anyway: the contract's limits are upper bounds, and the SDK's bundled table of mainnet limits says 50 write entries, under which a refund fits about 12 one-purchase investors ([interface 12](interface.md#12-risks)).

**Who is in a batch.** The investors to release or refund are those with a reservation on chain (`purchased` events), not only the backend's confirmed orders; an on-chain buyer missing from the backend's list is never served. Investors with nothing reserved are skipped, so a stale list is harmless; an investor whose payment transfer fails fails the whole call, and the backend leaves them out and retries the rest. With USDC that is a dropped trustline (SAC 13), which the investor fixes by adding it back, after which the backend retries them; or a balance frozen by Circle (SAC 11), which only Circle lifts. Their refund waits on chain by design: there is no refund to another address, which would let a frozen investor move money Circle has frozen. A cooling-off refund blocked the same way can outlast its window; once the window closes, the investor's money follows the offering's outcome.

**Unsold tokens and `admin_transfer`.** `finalize` burns whatever unsold tokens are still in the sale contract. The token's `xfer_admin` (the tokenizer) can move unsold tokens out before that, and `finalize` only checks that every sold token is still there (6217), so where the leftovers go is ultimately the tokenizer's choice; otherwise they are burned. Decided in the L4 audit review (2026-10-23).

**A restore the allowlist refuses.** Only a fault in the allowlist (a bug, a bad upgrade) can make it refuse: a submitter cannot provoke it, since running out of resources or leaving entries out of the footprint aborts the whole transaction instead of failing the sub-call. The room of the receipts `restore_skipped` names stays charged until their months end; the allowlist has no call that gives usage back, so the backend can only compensate the current month by raising the investor's cap with `set_allocations`, which raises every month. Each receipt's month and amount are readable through the allowlist's `receipt`. Those receipts also stay in the allowlist's receipt book, which holds at most 100 per offering and investor (6107): after about five refused restores of 20, that investor can no longer buy in that offering.

**Assets sent outside the calls.** The sale contract counts only what its calls move. Tokens an investor sends back to it after release are recoverable only through the token's `admin_transfer`; payment sent to it directly, outside `buy`, belongs to nobody in its accounting and cannot be withdrawn.

## Differences from Base

- **A Closing state, and success only after the last window.** Base: `finalizeSale` moves to Successful at once; `releaseTokens` has no access control and zeroes the position, so a third party can end a cooling-off (SCAN-01); `withdrawBrla` can empty the escrow while refunds are still owed (NF-04, accepted); a refund after finalize can leave the offering below its minimum and Successful. Here none of the three can happen. The team is asked to confirm the shape ([interface 11](interface.md#11-open-points)).
- **Buying can close by itself.** The purchase that sells the last token moves to Closing; Base keeps a sold-out offering Active until the owner finalizes.
- **`finalize` confirms success, and anyone calls it.** It replaces `finalizeSale`; Base's `markSaleFailed` is gone, since Closing always holds the minimum: the outcome is fixed when `finalize` lands, which needs no signing ceremony; until then the owner may cancel. `cancel` (Base's `enableRefunds`) stays the owner's and is the only way to Failed; it also works in Closing until `finalize` lands. `close` requires the minimum.
- **Back to Active.** New: a cooling-off or tokenizer refund in Closing that leaves the offering below its minimum reopens buying by itself, and the owner may `reopen` too while tokens are left.
- **Unsold tokens are burned at finalize** (provisional, pending the team's legal answer; the alternative is sending them to the issuer, a one-line change). In Base they stay in the contract after success (SCAN-02) and would take a share of every distribution. The token gained a `burn` that only its initial holder may call.
- **Cooling-off per purchase**, whole purchases, in Active and Closing. Base counted one window from the last purchase and allowed it in Successful.
- **`buy` keeps Base's shape:** money in, measured on arrival, an exact multiple of the price. No hard cap: `supply × price` is the ceiling.
- **Refunds restore the reservation's receipts by number**, one `restore` per investor, and the batch is sized in event units; an investor holds at most 20 live purchases, the allowlist's limit per call.
- **Pause is new.** Base's sale has none; the platform can pause, only the tokenizer unpauses (ADR 0003, flagged for the team), and what a paused sale blocks is the money toward the tokenizer, never the investor's exit.
- **Powers are stored addresses**, like the token's, instead of `Ownable` plus roles.
- **`withdraw_payment` takes every payout at once**, replacing several `withdrawBrla` calls in one Safe batch.
- **Removed:** `inventoryProvider`, `seedInventory` and `updateInventoryProvider` (the token mints to the sale's address, ADR 0006); the flags `isFinalized`, `refundsEnabled`, `inventorySeeded`, which `state` covers; `version()`, replaced by `schema_version` and `binver`; the hard cap.

## Events

Data fields are listed in sorted name order. Symbols: `reason` is `owner` | `sold_out` on `closed`, `owner` | `below_minimum` on `reopened`, and `cooling_off` | `owner` | `failed` on `refunded`; `from` and `to` on `state_changed` are `preparing`, `active`, `closing`, `successful`, `failed`.

| Event | Topics | Data | When |
|---|---|---|---|
| `configured` | `configured` | `{allowlist, cooling_off_secs, min_success_percent, owner, pauser, payment_asset, price, token, upgrader}` | Construction |
| `state_changed` | `state_changed` | `{from, to}` | Every transition |
| `activated` | `activated` | `{supply}` | `activate`, after `state_changed` |
| `purchased` | `purchased`, investor | `{at, paid, raised, receipt, reserved_paid, reserved_tokens, sold_tokens, tokens}` | `buy`. `paid` and `tokens` are this purchase; `reserved_*` the investor's totals afterwards; `raised` and `sold_tokens` the offering's. |
| `closed` | `closed` | `{finalizable_at, raised, reason, sold_tokens}` | `close`, and the purchase that sells out; before `state_changed`. `finalizable_at` is when `finalize` can pass; no refund moves it. |
| `reopened` | `reopened` | `{raised, reason, sold_tokens}` | After `state_changed`: the owner's `reopen` (reason `owner`), or a cooling-off or tokenizer refund that left the offering below its minimum (reason `below_minimum`), after its `refunded` |
| `cancelled` | `cancelled` | `{raised, sold_tokens}` | `cancel`, after `state_changed` |
| `finalized` | `finalized` | `{burned, raised, sold_tokens}` | `finalize` toward Successful, before `state_changed` |
| `released` | `released`, investor | `{paid, tokens}` | `release`, per investor served |
| `refunded` | `refunded`, investor | `{paid, raised, reason, receipts, sold_tokens, tokens}` | `cooling_off_refund`, `refund_purchases` and `refund`, per investor served. `receipts` are the purchases undone, by receipt number: in the order the owner listed them for reason `owner`, in ascending order for the other two. `raised` and `sold_tokens` are the offering's accounting afterwards. |
| `restore_skipped` | `restore_skipped`, investor | `{receipts}` | Before `refunded`, when the allowlist refused to restore the investor's room; `receipts` are the numbers that stayed charged ([Calls](#calls), a restore the allowlist refuses). |
| `payment_withdrawn` | `payment_withdrawn`, recipient | `{amount}` | `withdraw_payment`, per leg |
| `tokens_withdrawn` | `tokens_withdrawn`, to | `{amount}` | `withdraw_tokens` |
| `pause_changed` | `pause_changed`, caller | `{paused}` | `pause` and `unpause`, after OpenZeppelin's |
| `upgraded` | `upgraded` | `{from_schema_version, new_wasm_hash}` | `upgrade`, emitted by the old code |

The accounting figures on `purchased` and `refunded` let an indexer rebuild the offering's state from any later event. Also emitted, by the contracts the sale calls: the allowlist's `allocation_consumed` (before `purchased`) and `allocation_restored` (before `refunded`, one per receipt); the token's `transfer` on release and withdrawal and `burn` on finalize; the payment asset's `transfer` on every purchase, refund and payout; OpenZeppelin's `paused` / `unpaused`.

**Sizes.** Measured XDR encodings, pinned by a test: `released` 188 B, `refunded` 336 B with one receipt (`cooling_off`; 332 B with `failed` or `owner`) and 8 B per further receipt, `payment_withdrawn` 168 B, `purchased` 404 B. The batch arithmetic is under [Calls](#calls).

## Errors

| Code | Name | When |
|---|---|---|
| 6200 | `NotPreparing` | `activate` outside Preparing |
| 6201 | `NotActive` | `buy` or `close` outside Active |
| 6202 | `NotSuccessful` | `release` or `withdraw_payment` outside Successful |
| 6203 | `NotFailed` | `refund` or `withdraw_tokens` outside Failed |
| 6204 | `InventoryMissing` | `activate` while the sale contract does not hold the whole supply |
| 6205 | `NonPositiveAmount` | A purchase, a payout leg or a token withdrawal of zero or less |
| 6206 | `NotWholeTokens` | What arrived for a purchase is not an exact multiple of the price; `preview_tokens` of a non-multiple |
| 6207 | `ExceedsSupply` | A purchase beyond the tokens left; `reopen` once everything is sold |
| 6209 | `NothingReceived` | No payment arrived for a purchase |
| 6212 | `CoolingOffClosed` | `cooling_off_refund` with no purchase still inside its window |
| 6213 | `NothingReserved` | `cooling_off_refund` by, or `refund_purchases` for, an investor with nothing reserved |
| 6214 | `CoolingOffOpen` | `finalize` while a window is still open |
| 6215 | `BatchTooLarge` | More than 30 in `release`, 30 legs in `withdraw_payment`, 16 investors or 48 units in `refund`; no receipt or more than 20 in `refund_purchases` |
| 6216 | `InvalidConfig` | A constructor argument outside its limits; `activate` with a supply over `MAX_SUPPLY` |
| 6217 | `TokensMissing` | `finalize` toward Successful while the sale contract holds fewer tokens than it sold |
| 6218 | `ExceedsWithdrawable` | `withdraw_payment` beyond `raised − withdrawn` |
| 6219 | `NotSale` | `activate` before the sale contract holds `sale` on the allowlist |
| 6220 | `TooManyPurchases` | A purchase by an investor already holding 20 live purchases here |
| 6221 | `NotClosing` | `finalize` or `reopen` outside Closing |
| 6222 | `NotOwner` | A signed caller that is not `owner` |
| 6223 | `NotPauser` | A signed caller that is neither `pauser` nor `owner`, on `pause` |
| 6224 | `NotUpgrader` | A signed caller that is not `upgrader` |
| 6225 | `NotOpen` | `cancel`, `cooling_off_refund` or `refund_purchases` once the offering is decided, or before it is activated |
| 6226 | `InvalidRecipient` | A `withdraw_payment` leg to the sale contract itself |
| 6227 | `NotInitialHolder` | `activate` against a token whose initial holder is not this sale contract |
| 6228 | `BelowMinimum` | `close` while the offering is below its minimum; `finalize` if Closing ever lost the minimum, which only a bug could cause |
| 6229 | `DuplicateReceipt` | A purchase whose allowlist receipt number the reservation already holds, which only an allowlist fault could cause |
| 6230 | `UnknownReceipt` | `refund_purchases` naming a receipt the investor's reservation does not hold, or the same receipt twice |

6208, 6210 and 6211 are unused: the hard cap and `mark_failed` of the draft are gone.

Codes from the contracts it calls, which surface unchanged:

- **allowlist:** 6100 `InvestorNotEnabled`, 6101 `AllocationExceeded` and 6107 `TooManyReceipts` during `buy`; 6103 `ReceiptNotFound` would mean a bug, and a refund absorbs it as `restore_skipped`; 2000 `Unauthorized` on `buy` if the sale contract's `sale` role was revoked (its refunds keep working);
- **token:** 100 `InsufficientBalance` on a token withdrawal beyond the balance; 1000 `EnforcedPause` on `release`, `withdraw_tokens` and the burn inside `finalize` while the token is paused; 6000 if the sale contract were removed from the token's whitelist;
- **payment asset** (a Stellar Asset Contract), during a purchase, refund or payout: 10 `BalanceError`, 11 `BalanceDeauthorizedError` (Circle can freeze an investor's balance and the sale contract's own escrow), 13 `TrustlineMissingError` ([interface R6](interface.md#r6-error-codes));
- **OpenZeppelin:** 1000 `EnforcedPause` and 1001 `ExpectedPause` from the sale's own pause.

The sale never returns 2000 or 2007 itself: a signed but wrong caller gets the power's own code. A missing signature fails as `Error(Auth, InvalidAction)`, not as a contract code ([interface 7.1](interface.md#71-codes)).

## Storage and expiry

- Reservations: one persistent entry per investor with something reserved, written by `buy`, `cooling_off_refund` and `refund_purchases`, removed by `release`, `refund` and a cooling-off or tokenizer refund that empties it. At most 20 live purchases; about 1.7 KB at 20.
- Powers, contracts, terms, state, the accounting and the latest purchase's time: instance, with OpenZeppelin's pause flag and schema version.

**Policy.** Every state-changing call tops the instance up to the network maximum once it falls a month below it, and `buy`, `cooling_off_refund` and `refund_purchases` do the same for the reservation they write, so a quiet offering (Closing for five days, Successful with late releases, Failed with late refunds) does not archive between touches. The reads extend nothing. The token and the allowlist keep their own entries alive: the sale contract's token balance on every transfer and burn, its `sale` role on every consume and restore. An archived reservation is not gone: the call that touches it restores it, so a late release or refund works provided the submitter simulates it afresh ([interface 9](interface.md#9-storage-and-expiry)).

## Tests

`scripts/test.sh` builds the upgrade fixtures and runs the tests; CI runs the same script. One seam: the contract client in the Soroban test environment, beside the real `offer-allowlist` and `offer-token` (dev-dependencies) and a Stellar Asset Contract as the payment asset, with the ledger time pinned per test. The modules follow the D2 vocabulary:

| Module | Covers |
|---|---|
| `state` | Every transition: activate (and its two checks), close by the owner and by a sell-out, close below the minimum refused (6228), reopen, reopen after a sell-out refused (6207), cancel from Active and from Closing, cancel after the last window with the token paused, refused once finalized (6225), finalize at the window boundary, at exactly the minimum, with everything sold, with sold tokens missing; every state rejection; release, refund, payout and token withdrawal in their states; `finalizable_at`; activate against a token that names another initial holder (6227); a refund below the minimum during Closing reopening buying (also at the window's last second), a refund that keeps the minimum or follows a sell-out staying in Closing, a refund in Active changing nothing |
| `authorization` | A signed wrong caller per privileged call gets the power's code; an unsigned call fails at authorization (every privileged call, `buy` and `cooling_off_refund`); activate, finalize, release and refund with no auths at all, the burn and the transfers inside them included; exact-signer positives, the investor's purchase tree with the payment sub-call among them; nobody refunds in an investor's name |
| `boundary` | Price multiples and non-positive amounts; the last token and one more; 20 purchases and the 21st, freed by a cooling-off; 30 and 31 for release and payouts, 16 and 17 for refunds; the unit budget (47 fits, 50 does not) checked before any transfer; full release, refund and payout batches measured under the documented network limits; a payment asset that keeps a fee (credits what arrived; nothing arrived) and one that credits more (cannot reserve past the supply); a duplicate in a refund list charged once; `preview_tokens` of zero; the purchase cap fitting one allowlist `restore`; a refund restoring only the reservation's own receipts; a supply over `MAX_SUPPLY` refused at activation |
| `cooling_off` | Inside the window, at its last second, after it; a refund that still pays when the allowlist refuses the restore; only the purchases still in their window come back; a purchase charged to one month undone in the next gives that month's room back; in Closing; nothing reserved; after the offering is decided; after release; 20 purchases in one call; a second request with nothing left |
| `idempotency` | Release and refund twice and with duplicates; a never-buyer skipped; close, reopen, close; every read agrees with the writes |
| `pause` | A paused sale blocks `buy`, `release`, the withdrawals, never cooling-off, refunds, close, reopen, cancel or finalize; a paused token blocks release and the burn inside finalize; OpenZeppelin's 1000 and 1001 |
| `tokenizer_refund` | The chosen purchase comes back and the others stay; a purchase past its window; several receipts, the last ending the reservation; an unknown receipt, a number only another investor holds, or a repeated one fails the whole call (6230); none or more than 20 receipts (6215); nothing reserved; only the owner, the investor included; before activation and once decided; Closing staying above the minimum and reopening below it; after a sell-out; while paused; a refused restore; a purchase undone months later gives its own month's room back; the failed-offering refund after a tokenizer refund pays only what is left |
| `failure` | The constructor's limits (6216) and the limits themselves; 6100 and 6101 surfacing through `buy`; an unfunded investor failing in the payment asset; a balance frozen by the asset's issuer failing the whole refund batch, and the batch passing once unfrozen; payout and withdrawal amounts, a leg to the sale itself (6226) and a total that overflows (6218); a refund batch pays everyone whole, and still pays when the allowlist refuses the restore; an allowlist that repeats a receipt number refused (6229); the one-year window limit |
| `events` | Exact events and order for construction, activate, buy, the sell-out, close (with `finalizable_at`), reopen, cancel, finalize, release, the three refunds, payouts, pause and token withdrawal; `restore_skipped` with its receipts before `refunded`; the measured sizes |
| `upgrade` | Swap to `offer-sale-upgrade-fixture`, a test-only second binary, with the exact `upgraded` event; state, accounting, terms, powers, contracts, the latest purchase's time, two investors' reservations with their purchases, the pause flag and `schema_version` survive; the upgraded code can upgrade again under the same gate; a hash never uploaded fails; a non-upgrader cannot swap |
| `ttl` | The instance on construction, after a quiet month, on the owner's calls and finalize; the reservation on purchase and on a partial refund; reads extend nothing |
| `fuzz` | Random sequences of calls by random actors (buys, cooling-off refunds, close, reopen, cancel, finalize, release, refunds, withdrawals, pause, clock moves) beside a model that predicts each outcome down to the error code, the allowlist's, the pause's and the assets' included; after each step the state, accounting, reservations, balances and allowlist charges match the model, the state moves only along the lifecycle's edges, and a refused call changes nothing; each sequence runs ten random steps after a short set-up prefix weighted toward the decided states, with the checks after every step; a rare crowd of 43 one-token purchases reaches the purchase cap and the refund unit budget, checked once at its end. A second property runs the constructor with random terms: a non-positive price, a cooling-off outside one day to one year or a minimum outside 10 to 100 percent is refused with `InvalidConfig`, and every config inside, the bounds included, is kept as sent. At proptest's default 256 cases |
