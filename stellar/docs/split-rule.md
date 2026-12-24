# Split rule, version 1

An offering's raise is paid to several parties at once. The split gives each party its percentage of the raise, and that percentage is its commission. This page states how the percentages are set and which entry of the platform's ledger each contract event makes. What each event means is in [interface.md, section 8](interface.md#8-grant-vocabulary-and-aum-inputs).

The rule is the platform's. The sale contract knows only the payees and amounts it is given.

## The default percentages

| Party | With accredited offices | With no office | With no issuer and no office |
|---|---|---|---|
| Platform | 0.15% | 0.15% | 0.15% |
| Issuer | 94% | 94% | |
| Accredited offices, together | 3% | | |
| Tokenizer | 2.85% | 5.85% | 99.85% |

The tokenizer takes what the others leave, so the platform's part comes out of the tokenizer's. For an offering with accredited offices and no issuer, the tokenizer sets the percentages.

**Which offices share the 3%.** An investment credits the accredited office that has the investing account as an active client when the split is prepared. An office takes part when it is assigned to the offering, has a treasury on the offering's chain, and at least one investment credits it. Investments that were refunded do not count. The offices share equally, whatever each one's clients invested. The division is made in hundredths of a percent, rounded down, and the last office takes the remainder.

**No identity on chain.** The link between an investor and an office lives in the platform. The chain sees only the offices' treasury addresses.

## Setting and approving the split

1. The tokenizer saves the split of each offering, with the default percentages or others. They have at most two decimals and add up to 100%. The platform's percentage cannot be changed.
2. The saved split can be changed until a distribution is proposed. It opens again if the proposal ends without paying, and stays closed once a distribution is confirmed.
3. The proposal fixes the payees and the amounts. The officers of the tokenizer's treasury approve a payment that names each of them, and the sale contract pays every share in one transaction.

No share is paid before the sale is closed and every cooling-off window is over.

## The amounts

The raise is what the investors paid, less refunds. Each share is the raise times the percentage, rounded down to the asset's smallest unit. The last payee of the split takes what rounding leaves, so the shares always add up to the raise.

## From event to ledger entry

| Event of the sale contract | Ledger entry | What it changes |
|---|---|---|
| `purchased` | One: the payment leaves the investor's account | The investment is paid and counts in the raise |
| `refunded`, for any reason | One per buyer: the payment comes back, naming the investments it reverses | Those investments are refunded and leave the raise |
| `released` | One per buyer: the units enter the investor's account | The investments are delivered |
| `payment_withdrawn` | One per payee: its share enters the payee's account | The commission is paid |
| `activated`, `closed`, `reopened`, `cancelled`, `finalized`, `state_changed`, `pause_changed` | None | The offering's state |
| `tokens_withdrawn`, `restore_skipped`, `configured`, `upgraded` | None | Nothing in the raise or the commissions |

The allowlist's events make no entry either. They change how much an account may still invest.

An entry's amount is read from the token's `transfer` event that accompanies the sale's event in the same transaction. An entry is identified by the chain, the transaction, the position of that `transfer` and its direction. Reading the same transaction again finds the entry and adds nothing.

A commission has an entry only once it is paid. An investment undone in its cooling-off leaves the raise before any share is counted, and a sale declared failed pays no share, so a paid commission never has to be reversed.

## Versions

| Version | Date | Change |
|---|---|---|
| 1 | 2026-12-22 | First version |
