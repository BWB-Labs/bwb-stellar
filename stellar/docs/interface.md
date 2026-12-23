# Backend ↔ contracts interface

| | |
|---|---|
| Version | 1.3 |
| Status | Tranche 1 delivered; under review ([#26](https://github.com/BWB-Labs/bwb-stellar/issues/26)). `offer-distributor`, `offer-holdings-distributor` and the three factories added in Tranche 2 ([#28](https://github.com/BWB-Labs/bwb-stellar/issues/28), [#29](https://github.com/BWB-Labs/bwb-stellar/issues/29), [#30](https://github.com/BWB-Labs/bwb-stellar/issues/30)) |
| Contracts | `offer-token`, `offer-allowlist`, `offer-sale` (Tranche 1); `offer-distributor`, `offer-holdings-distributor`, `offer-factory`, `offer-distributor-factory`, `offer-holdings-distributor-factory` (Tranche 2) |
| Stack | soroban-sdk 26.1, OpenZeppelin Stellar Contracts 0.7.2; mainnet on protocol 29, testnet on 30 |

This document defines how the BWB backend works with the Soroban contracts that carry BWB's offerings on Stellar. Each contract has its own document with its calls, events and errors:

- [offer-token.md](offer-token.md): the investor's quota token, one per offering.
- [offer-allowlist.md](offer-allowlist.md): who may invest and up to how much, one for the whole platform.
- [offer-sale.md](offer-sale.md): escrow and lifecycle of one offering.
- [offer-distributor.md](offer-distributor.md): a list of recipients paid in one call from the owner's account, one per offering (Tranche 2).
- [offer-holdings-distributor.md](offer-holdings-distributor.md): an offering's returns paid to whoever holds its quotas, deposited by the issuer and claimed per holder, one per offering (Tranche 2).
- [offer-factory.md](offer-factory.md): creates an offering's token and sale contract in one call, wired and Active, one for the whole platform (Tranche 2). It also describes `factory-core`, the roles and functions the three factories share.
- [offer-distributor-factory.md](offer-distributor-factory.md) and [offer-holdings-distributor-factory.md](offer-holdings-distributor-factory.md): create an offering's two distributors, one factory each for the whole platform (Tranche 2).

## Contents

- [In one page](#in-one-page)
- [Life of an offering](#life-of-an-offering)
- Decisions
  1. [Parties, roles and keys](#1-parties-roles-and-keys)
  2. [From Base to Stellar](#2-from-base-to-stellar)
  3. [Premises](#3-premises)
  4. [Invocation and authorization](#4-invocation-and-authorization)
  5. [Flows](#5-flows)
  6. [Events](#6-events)
  7. [Errors](#7-errors)
  8. [Grant vocabulary and AUM inputs](#8-grant-vocabulary-and-aum-inputs)
  9. [Storage and expiry](#9-storage-and-expiry)
  10. [What the backend registry needs](#10-what-the-backend-registry-needs)
  11. [Open points](#11-open-points)
  12. [Risks](#12-risks)
- [Reference](#reference)
  - [R1. Stellar terms](#r1-stellar-terms)
  - [R2. Signing details](#r2-signing-details)
  - [R3. Multisig signature format](#r3-multisig-signature-format)
  - [R4. Inherited event shapes](#r4-inherited-event-shapes)
  - [R5. Event sizes](#r5-event-sizes)
  - [R6. Error codes](#r6-error-codes)
  - [R7. Network limits](#r7-network-limits)
  - [R8. Registry IDs](#r8-registry-ids)
- [Changelog](#changelog)

## In one page

**What this is.** The agreement between two layers: the BWB backend and the Soroban contracts. It says how the backend calls the contracts, who signs each call, what the contracts report back, and the rules both sides rely on. The contracts port BWB's Base (EVM) contracts. Where the Base backend already does something and Stellar can do it the same way, this document keeps Base's shape. Where Stellar can't, it says what replaces it. The three contracts are delivered (L2–L4) and deployed on testnet; this document describes them as they are.

**Who it is for.** The BWB backend team, the reviewer who accepts it, and AI agents that use it as context. The decision sections (1–12) read top to bottom. Byte formats, measured sizes, error-code ranges, network limits and IDs sit in the [Reference](#reference) part at the end.

**What a backend developer must know.**

- **Who signs.** BWB builds, simulates and submits every transaction and pays its fee. The investor, or the officers of an organization's treasury, sign only an *authorization entry*: a 32-byte hash that approves one call with fixed arguments. This is pattern (B), the recommended one ([4.1](#41-two-patterns)). The tokenizer's treasury signs closing, reopening and cancellation, payout, pause and unpause, whitelist and URI changes, admin transfers and token withdrawal. The platform hot key writes the allowlist and, as a deployer, creates offerings through the factories. The platform multisig holds the upgrades and can pause (flagged for the team), and owns the factories ([1](#1-parties-roles-and-keys)). Activation, finalization, release and refunds need no signature at all.
- **How deployment works.** The platform hot key creates an offering with one call to the Offer factory, `create_offer`, which deploys the token and the sale contract, grants the sale contract `sale` on the allowlist and activates it; the offering is Active when the call returns. The distributors come from two more factories, one call each. In Tranche 1 (T1) the repository's deploy script deployed each offering in four transactions, and the backend only registered the addresses it recorded ([5.1](#51-deploying-an-offering)).
- **How a purchase is confirmed.** A successful transaction means `buy` passed; the backend reads the amounts from its `purchased` event, which is also what the ledger and the indexer keep. A rejected purchase fails the transaction with an error code and emits nothing; the failed transaction and its code are the rejection evidence. RPC keeps transactions for only about 7 days, so the backend stores the `getTransaction` response at confirmation ([5.3](#53-investing), [7.3](#73-rejections-as-evidence)).
- **What to read, and where.** Read current state by *simulating* the contracts' read functions: a dry run through RPC that changes nothing. Read history from events. RPC keeps events for only about 7 days, so the backend ingests them continuously from a stored cursor ([6.3](#63-ingestion)).
- **Units.** Payments are in USDC *stroops*, the 7-decimal base unit (1 USDC = 10,000,000 stroops). The allowlist cap is in stroops. Investor limits come from CVM 88 in BRL; whether the backend converts them or the team sets a separate dollar limit is pending the team ([3](#3-premises), [11](#11-open-points)). One token is one quota.
- **Success is declared only after the last cooling-off window (flagged for the team).** Buying stops when the tokenizer closes, only with the minimum sold, or when the last token sells; the offering waits in a new Closing state until every purchase's window has run out; then anyone finalizes it into Successful. An offering that cannot succeed is cancelled by the tokenizer. So in Successful nothing can be undone: release is immediate and open, the payout is uncapped, and the unsold tokens are burned (provisional, pending legal). The consequence, the same as under a capped payout: the tokenizer and the issuer are paid `cooling_off_secs` (5 days in BWB's offerings) after the last purchase ([3](#3-premises), [5.4](#54-closing-an-offering), [5.5](#55-after-success), [11](#11-open-points)).
- **Batches.** At most 30 investors per release call, 30 entries per allowlist batch, 30 payouts per `withdraw_payment`, and for refunds 16 investors within a budget of 48 event units (2 per investor served, 1 per live purchase). An investor holds at most 20 live purchases per offering ([3](#3-premises), [6.4](#64-batch-sizes)).
- **Open points** are listed in [11](#11-open-points). Each one changes this document through the changelog.

**Stability.** From 1.0, events change only by the [additive rule](#61-rules). Every change goes in the [changelog](#changelog) and is announced to the team.

**Out of scope.** Stellar protocol work that involves no contract here (account creation, reserve sponsorship, USDC trustlines, fee-payer account pools, network error handling), any TypeScript code, the AUM query, the evidence index, and key custody.

## Life of an offering

This walkthrough follows one offering from deployment to payout or refund. Each step links to its flow in [section 5](#5-flows).

1. **Deploy.** The platform hot key, a deployer on the Offer factory, calls `create_offer`. In that one call the factory deploys `offer-token`, which mints the whole supply to the sale contract's address, deploys `offer-sale` there, grants it `sale` on the allowlist and activates it: `activate` checks that the token names the sale contract as initial holder, that it holds the whole supply, within `MAX_SUPPLY`, and that it holds `sale`, then moves it from Preparing to Active. The backend registers the two addresses the call returns ([5.1](#51-deploying-an-offering)). In T1 the deploy script did the same in four transactions.
2. **Allowlist.** After KYC, the platform hot key, as `allocator`, writes the investor's cap, in stroops, to the global allowlist, and rewrites it only when compliance changes it. Usage is counted per UTC calendar month inside the contract, so nothing is reset and no job runs ([5.2](#52-allowlist)).
3. **Buy.** The investor signs an authorization for `buy(investor, amount)` and BWB submits it. The sale contract pulls the USDC into escrow, reserves tokens for the investor and consumes allowlist room, which leaves a receipt. Each purchase has its own cooling-off window ([5.3](#53-investing)).
4. **Cooling-off.** The investor may call `cooling_off_refund` to get back every purchase still inside its own window, while the offering is Active or Closing. In the same states the tokenizer's treasury may undo chosen purchases of an investor with `refund_purchases`, with no window ([5.7](#57-cooling-off)).
5. **Close.** Once the minimum is sold, the tokenizer's treasury may call `close`; the purchase that sells the last token closes buying by itself. The offering waits in Closing until the last window has run out; then anyone calls `finalize`, which makes it Successful. A cooling-off or tokenizer refund that leaves the offering below its minimum puts it back to Active; the treasury may also `reopen` while tokens are left. An offering that cannot succeed is cancelled (Failed) by the treasury, at any time until `finalize` lands ([5.4](#54-closing-an-offering)).
6. **After success.** The unsold tokens were burned at finalize. The backend releases tokens in batches right away, and the tokenizer's treasury pays every recipient in one `withdraw_payment` call ([5.5](#55-after-success)).
7. **After failure.** The backend refunds investors in batches, and the tokenizer's treasury may take the tokens back ([5.6](#56-after-failure)).
8. **Pause.** At any point, the tokenizer's treasury or the platform multisig may pause the token or the sale contract. Only the treasury unpauses ([5.8](#58-pause-admin-transfer-and-upgrade)).

```mermaid
sequenceDiagram
  participant HK as Platform hot key<br/>(BWB backend)
  participant INV as Investor
  participant IT as Tokenizer's treasury
  participant F as offer-factory
  participant S as offer-sale
  participant A as offer-allowlist
  participant T as offer-token
  participant U as USDC

  Note over HK,T: Deploy (5.1), one call to the Offer factory
  HK->>F: create_offer(salt, treasury, metadata, supply, config)
  F->>T: deploy offer-token, supply minted to the sale's address
  F->>S: deploy offer-sale
  F->>A: grant sale to the sale contract
  F->>S: activate (Preparing to Active)

  Note over HK,A: Allowlist (5.2)
  HK->>A: set_allocations(cap in stroops, enabled)

  Note over HK,U: Buy (5.3)
  INV-->>HK: signs authorization entry
  HK->>S: buy(investor, amount)
  S->>U: transfer investor to sale
  S->>A: consume
  S-->>HK: event purchased
  Note over INV,S: While Active or Closing, inside the window:<br/>cooling_off_refund (5.7).<br/>At the treasury's call, no window:<br/>refund_purchases (5.7)

  alt minimum sold
    IT->>S: close (Active to Closing), or the sell-out purchase
    Note over S: every window runs out
    HK->>S: finalize (anyone)
    S->>T: burn the unsold tokens (Closing to Successful)
    loop in batches of 30
      HK->>S: release
      S->>T: transfer tokens to each investor
    end
    IT->>S: withdraw_payment(payouts)
    S->>U: pay each recipient
  else cannot succeed
    IT->>S: cancel (to Failed)
    loop in batches of up to 16, 48 event units
      HK->>S: refund
      S->>A: restore(investor, receipts), per investor
      S->>U: return each payment
    end
    IT->>S: withdraw_tokens
  end
```

Activate, finalize, release and refund are open to anyone; the diagram shows the backend calling them because the backend runs those jobs.

## 1. Parties, roles and keys

Vocabulary follows the glossary of BWB's Base application and this repository's [`CONTEXT.md`](../CONTEXT.md).

- **Investor:** a user buying through their **wallet** (one signer), or an organization buying through its **treasury** (a threshold of officers; on Stellar, a native multisig account). The contracts treat both the same: an address that authorized the call.
- **Tokenizer:** the organization that administers an offering. Its treasury owns the offering's contracts. On Base, the owner and `transferAdmin` of every offering contract is the tokenizer organization's Safe (`tokenizerOrgId`); the issuer (the SPE, `issuerOrgId`) owns nothing on chain and only receives a payout share. This document follows that: **tokenizer** is the owner, **issuer** is a payout recipient. The one exception, added in 1.2, is the holdings distributor, which the issuer owns.
- **Issuer:** the organization (SPE) that raises the money. It receives one share of the payout and holds one role on the contracts: it owns its offering's holdings distributor, through which it pays returns.
- **Offering:** one `offer-token` contract plus one `offer-sale` contract.
- **Platform multisig:** BWB's own threshold account. It is used rarely.
- **Platform hot key:** a single BWB key held by the backend, which signs without a human.
- **Offer factory:** `offer-factory`, the one contract per network through which the backend creates an offering's token and sale contract. **Distributor factory:** `offer-distributor-factory` or `offer-holdings-distributor-factory`, which create an offering's two distributors ([offer-factory.md](offer-factory.md)).
- **Deployer:** an account allowed to call a factory's create function; the platform hot key.

| Role | Contract | Held by | Can |
|---|---|---|---|
| admin (stored address) | `offer-token` | tokenizer's treasury | manage the transfer whitelist and the offering URI, pause and unpause |
| `xfer_admin` (stored address, fixed at construction) | `offer-token` | tokenizer's treasury | move tokens between any two accounts, even while paused |
| owner (stored address) | `offer-sale` | tokenizer's treasury | close, reopen, cancel, refund chosen purchases of an investor, withdraw payment, withdraw tokens after failure, pause and unpause |
| owner (stored address) | `offer-distributor` | the treasury that pays, chosen at deploy | distribute from its own account, rescue a balance sent to the distributor by mistake, pause and unpause |
| access-control admin | `offer-allowlist` | platform multisig | grant and revoke the roles below; it is also the only upgrader (ADR 0008), and it can never renounce |
| owner (stored address) | `offer-holdings-distributor` | the issuer's treasury | deposit returns from its own account, withdraw any balance into its own account, pause and unpause |
| `pauser` (stored address) | `offer-token`, `offer-sale`, `offer-distributor`, `offer-holdings-distributor` | platform multisig | pause only, never unpause (ADR 0003, flagged for the team) |
| `upgrader` (stored address) | `offer-token`, `offer-sale`, `offer-distributor`, `offer-holdings-distributor`; on `offer-allowlist` the access-control admin itself | platform multisig | replace the contract's code |
| `allocator` | `offer-allowlist` | platform hot key; the Offer factory | write allocations; grant and revoke `sale`. Granted only by the admin. The Offer factory uses it only to grant `sale` to the sale contract it has just created |
| `sale` | `offer-allowlist` | each offering's `offer-sale` | consume room, nothing else. Restoring its own receipts needs no role, so revoking `sale` stops a sale contract's purchases, never its refunds |
| `owner` (stored address) | the three factories | platform multisig | add and remove deployers, set the WASM hashes and the stored values, replace the factory's code. No transfer function |
| `deployer` | the three factories | platform hot key | call the factory's create function, nothing else |

The stored addresses have no setter: they are fixed at construction, as Base's `transferAdmin` is. Rotating the treasury's officers keeps the same account address, so no setter is needed.

**Why the tokenizer's roles are stored addresses.** OpenZeppelin always lets its top access-control admin grant and revoke any role. A tokenizer holding it could grant itself `upgrader` or remove the platform's `pauser`. So the tokenizer holds plain stored addresses.

**`offer-token` has no access-control admin at all** (ADR 0005). Its four powers, `admin`, `xfer_admin`, `pauser` and `upgrader`, are all stored addresses fixed at construction. The platform holding OpenZeppelin's root would let it revoke or reassign the tokenizer's whitelist and forced-transfer powers, which Base never allowed. The contract doesn't know which party is which: the deploy passes the accounts. Changing a holder takes an upgrade. `offer-sale` follows the same model with `owner`, `pauser` and `upgrader`; only the allowlist uses OpenZeppelin's roles (ADR 0008).

Two choices here deliberately differ from what a reader might expect:

- **The platform holds upgrades, not the offering's admin.** In Base, the tokenizer's Safe owns its offering, but the code changes through the factory's beacon, which only the platform Safe controls. Since protocol 28 (CAP-85) Soroban has a beacon equivalent: a contract can take its code from a Wasm-hash entry owned by another contract, so one write upgrades every instance. It needs soroban-sdk ≥ 28, so the contracts (sdk 26) upgrade one by one with `update_current_contract_wasm`. Keeping the split means a fix doesn't need a signing ceremony from every tokenizer. The L8 factories have no beacon: a new WASM hash in a factory changes only the contracts it creates afterwards. A fleet upgrade through CAP-85 goes with the sdk 28 move ([11](#11-open-points)).
- **The platform can pause any offering, but only the tokenizer unpauses.** Implemented on both contracts (ADR 0003) and flagged for the team, since it is a governance change. In Base, only the offering's owner pauses token transfers, and the sale contract has no pause. The platform could still stop purchases there by revoking the sale contract's allowlist `controller` role or disabling allocations. Stellar makes this explicit with `pauser`.

`allocator` is the admin role of `sale`, so an allocator grants `sale` to each new sale contract without the admin, as Base's `setControllerFromController` lets the backend; offering deployment depends on it. Since L8 the allocator that does it is the Offer factory, inside `create_offer`, which is why the admin grants it `allocator` once per network. A sale contract holds no other power, which closes the Base audit's NF-01 (every controller could escalate) that BWB had accepted. Only the admin grants `allocator`. The containment runbook for a leaked hot key is in [offer-allowlist.md](offer-allowlist.md#roles).

**Base and Stellar side by side.** The split of power is the same. A Safe becomes a native multisig account. The upgrade path changes in T1 because the contracts are on sdk 26, which can't use CAP-85.

```mermaid
flowchart LR
  subgraph Base
    direction TB
    PS[Platform Safe]
    PW[Platform server wallet]
    OS[Tokenizer org's Safe]
    BAL[Allowlist]
    BF[Factories + beacon]
    BT[Offering token]
    BS[Offering sale]
    PS -->|owns| BAL
    PS -->|owns, upgrades every offering via beacon| BF
    PW -->|controller| BAL
    PW -->|controller, deploys| BF
    BF -->|creates| BT
    BF -->|creates| BS
    OS -->|owns, transfer admin| BT
    OS -->|owns| BS
    BS -->|controller| BAL
  end
  subgraph Stellar
    direction TB
    PM[Platform multisig<br/>native account]
    HK[Platform hot key]
    IT[Tokenizer's treasury<br/>native multisig]
    SF[Offer factory]
    SAL[offer-allowlist]
    ST[offer-token]
    SS[offer-sale]
    PM -->|admin, upgrader| SAL
    PM -->|owner| SF
    PM -->|pauser, upgrader| ST
    PM -->|pauser, upgrader| SS
    HK -->|allocator, submits txs| SAL
    HK -->|deployer| SF
    SF -->|allocator| SAL
    SF -->|creates| ST
    SF -->|creates| SS
    IT -->|admin, xfer_admin| ST
    IT -->|owner| SS
    SS -->|sale| SAL
  end
```

The two Distributor factories, not drawn, have the same owner and deployer and create the distributors. In T1 the deploy script, signed by the deployer key, deployed the token and the sale contract instead of the factory.

**Recommended custody.** The decision is BWB's.

- **Platform multisig:** 2 of 3, at the account's medium threshold. Soroban authorization checks the medium threshold (a native account's signer-weight threshold, see [R1](#r1-stellar-terms)).
- **Threshold setup.** A native account starts with low, medium and high thresholds of **0**, which means any single signer authorizes everything. Set the medium threshold to the quorum, the high threshold at or above it (high governs adding or removing signers and changing thresholds), and the master key's weight to 0 or count it in the weights. Circle's USDC issuer, for reference, uses low = medium = high = 2.
- **Platform hot key:** a single key, limited to `allocator`, `deployer` on the factories, and submitting transactions. On testnet it is also the T1 deploy script's deployer key. It can't move funds. A leaked key lets an attacker change allocations, revoke the sale contracts' `sale` role (which stops their purchases until the role is granted back; their refunds keep working), grant `sale` to accomplices and create contracts through the factories until the owner removes it as deployer; it cannot add allocators or deployers, or upgrade. The runbook is in [offer-allowlist.md](offer-allowlist.md#roles).
- **Treasuries:** whatever threshold the organization configures, with the same threshold setup. Soroban checks only the medium threshold. Base's app sets its own quorum per approval type (every signer for finalize and distribution, the Safe threshold for deployment), which can be stricter than the Safe's; on Stellar any stricter quorum stays an app-level rule.
- **Testnet (Tranche 1):** single keys for every role.

## 2. From Base to Stellar

The Base backend's layer, part by part, and what each part becomes.

| Part | Base today | Stellar | Verdict |
|---|---|---|---|
| Who signs, who submits | The investor's Privy wallet signs a UserOp hash and the platform relays it through Notus; the investor pays gas in BRLA. A treasury's signers sign a Safe hash and the platform executes. | The investor or treasury signs a Soroban authorization, and BWB submits: pattern (B), recommended ([4.1](#41-two-patterns)). BWB pays every fee. | Same shape, new fee model |
| Deploying an offering | One atomic batch of 11 calls through factories (token, sale and a per-offering TokenDistributor, plus seeding, wiring and three ownership transfers), approved in-app by the tokenizer's officers and driven by the backend | One call to the Offer factory creates the token and the sale contract, grants the role and activates; one call to each Distributor factory creates a distributor. Three factories instead of Base's four, signed by the platform hot key as deployer ([5.1](#51-deploying-an-offering), [offer-factory.md](offer-factory.md#differences-from-base)). T1 offerings were deployed by the repository's script, and the backend only registered addresses. | Changes |
| Allowlist writes | `setAllocations` after KYC, `resetConsumed` monthly | `set_allocations` after KYC and when compliance changes a limit. No reset and no periodic job: usage is counted per UTC month inside the contract (ADR 0007). The cap is in USDC stroops. Who converts it from the BRL limit, or whether a separate dollar limit applies, is pending the team ([3](#3-premises), [11](#11-open-points)). | Reset removed, new unit |
| Investing | `approve` + `buyWithBrla` | One `buy`. The investor's authorization covers the USDC transfer inside it. | Simpler |
| Finalize | `finalizeSale`, by the owner, at once | `close` by the owner (or the sell-out purchase), a Closing state while the cooling-off windows run out, then `finalize` by anyone into Successful; `close` needs the minimum, `cancel` is the only way to Failed; `reopen` from Closing | Changes |
| Release and payout | One Safe batch: `releaseTokens` in chunks of 200, then one `withdrawBrla` per stakeholder | `release` in batches of at most 30, right after finalize; `withdraw_payment` takes every payout in one call, uncapped | Changes |
| Confirming an investment | Read `TokensPurchased` from the receipt | Read `purchased` from the transaction's events | Same rule, new format |
| Reading state | RPC reads; raw storage slots for the allowlist; a partial subgraph | Read functions through simulation (the allowlist gains getters), and events from RPC, which keeps them about 7 days. In T2 the L5 indexer replaces the RPC reads. | Changes |
| Failures | Revert strings, decoded by Notus | Numeric error codes in one block per contract ([7](#7-errors)) | Changes |
| Roles | Platform Safe, platform server wallet, the tokenizer organization's Safe | Platform multisig, platform hot key, the tokenizer organization's treasury (native multisig) | Same split |

Base's backend never calls cancellation, mark failed, refunds, cooling-off, pause, admin transfer or token withdrawal (`withdrawOfferTokens`, Stellar's `withdraw_tokens`). The contracts have them and the grant requires them, so [section 5](#5-flows) defines those flows for the first time.

## 3. Premises

The interface holds under these premises. Changing one is a design change, not a defect.

- **One payment asset.** Each offering's payment asset is a constructor parameter. In practice it is USDC for every offering. The allowlist cap is a single number in USDC stroops (7 decimals) shared across offerings, so a second payment asset needs a new design. The kickoff's yield plan may press on this premise ([12](#12-risks)).
- **No exchange rates on chain.** The cap is in USDC stroops, whichever option the team picks. Investor limits come from CVM 88 in BRL. Base needed no conversion because 1 BRLA = R$1. That no longer holds, and neither does "one real per quota". **Recommended, pending the team:** the backend converts the BRL limit into stroops when it writes an allocation, at KYC approval and when compliance changes the limit; there is no periodic rewrite and no reset on the allowlist. The alternative is a separate dollar limit for Stellar. The team also decides whether the CVM 88 limit is shared across chains, since the Base and Stellar allowlists are separate ([11](#11-open-points)).
- **Price.** The price per token, in USDC stroops, is fixed at deployment. A purchase must pay an exact multiple of it. There is no hard cap: `supply × price` is the most an offering can raise, which is what Base's factory set the hard cap to. Who chooses the price, and at what exchange rate, is part of the same open point.
- **Token.** 0 decimals: one token is one quota. It doesn't rebase and has no snapshot (a consequence for future holdings distributions, [12](#12-risks)). Only its initial holder, the sale contract, may burn, and only its own balance: that is how the unsold quotas are retired at finalize (provisional, pending the team's legal answer; [11](#11-open-points)). `burn_from` always fails.
- **Fee on transfer.** The sale contract measures its USDC balance before and after each incoming transfer and credits what actually arrived, as in Base. What arrived must be an exact multiple of the price. A Stellar Asset Contract can't charge transfer fees; the check guards against a non-SAC payment asset.
- **Batches.** At most 30 investors per `release`, 30 entries per `set_allocations`, 20 receipts of one investor per `restore`, 30 payouts per `withdraw_payment`, and for `refund` 16 investors within 48 event units: an investor served costs 2 units, each of their live purchases 1 (one 292 B `allocation_restored` each), checked before any transfer. An investor holds at most 20 live purchases per offering. Sized against 16,384 B of events, 200 write entries and 400 footprint entries per transaction (testnet, read 2026-10-20, [R7](#r7-network-limits)); events bind first ([6.4](#64-batch-sizes)).
- **Cooling-off.** An investor may undo a purchase and get its payment back within the offering's window, counted from that purchase; the sale contract keeps each purchase by its allowlist receipt number, and a request returns every purchase still inside its own window. This holds while the offering is Active or Closing. **Success is declared only once no purchase can be undone:** `finalize` is refused until the latest purchase's window has run out, so nothing is released, withdrawn or burned while a refund is still possible. This replaces the draft's per-investor release guard and payout cap (ADRs 0002 and 0004, superseded) with one rule, and closes Base's SCAN-01 and NF-04 at the root. The consequence the team is asked to accept, the same as under the guards: the tokenizer and the issuer are paid `cooling_off_secs` (5 days in BWB's offerings) after the last purchase. Flagged for the team ([11](#11-open-points)).

## 4. Invocation and authorization

A Soroban transaction has a *source account*, which submits it, pays the fee and uses up one of its sequence numbers. Any other account whose approval a call needs signs an *authorization entry* instead: an approval for that one call and the sub-calls it makes, with those arguments. Terms are collected in [R1](#r1-stellar-terms).

### 4.1 Two patterns

The contracts are identical under both patterns. Each user-facing call authorizes its investor itself, and a multisig treasury authorizes exactly like a single-key wallet. **Recommended: (B).**

- **(A) The investor is the transaction source and BWB fee-bumps.** The investor signs the whole transaction. BWB wraps it in a *fee-bump* transaction, an outer transaction that pays the fee for an already signed inner one.
- **(B) BWB is the transaction source and the investor signs only an authorization entry.** BWB builds, simulates and submits the transaction. The investor signs a 32-byte hash of "this call, with these arguments".

| | (A) investor source + fee-bump | (B) BWB source + authorization entry |
|---|---|---|
| What the investor signs | The inner transaction: resources, resource fee, sequence number | Only the authorization: network, nonce, expiry ledger, invocation tree |
| Retry or re-simulation after signing | Needs a new signature. A fee-bump can't change the inner resource fee. | BWB rebuilds the transaction's resources and fee freely, keeping the signed authorization entry unchanged ([4.3](#43-signing-rules)). The signature stays valid until it expires or the transaction succeeds. |
| Sequence number | The investor's, consumed even on failure | BWB's |
| Investor account must exist | Yes | Yes. The host loads the account to check signatures. |
| Investor needs XLM for fees | No | No. The account's minimum balance (base reserve plus the USDC trustline) or its sponsorship is out of scope. |
| Treasury multisig | Signatures are bound to the treasury's sequence number and go stale if it moves | Officers sign the same hash independently, at any time before expiry |
| Transaction hashes | Two: outer and inner. An inner failure shows as `txFEE_BUMP_INNER_FAILED`, with the inner hash in the result. | One |
| Cost | The fee-bump counts as one more operation | Lower |
| What the wallet must sign | A 32-byte transaction hash, ed25519 | A 32-byte hash, ed25519 |

Privy supports Stellar at its Tier 2: it signs a raw 32-byte hash with ed25519, server side and client side. Either pattern fits. Privy does not broadcast or sponsor on Stellar.

**Why (B):**

- **It mirrors Base.** There, the investor signs a UserOp hash and the platform relays; treasury officers sign offline and the platform executes.
- **The signature covers no fee or sequence number.** BWB can retry, re-simulate and adjust fees without asking the investor again, as long as it keeps the signed authorization entry.
- **Treasury officers can sign the same hash independently** until it expires, and no signature goes stale. This also removes Base's "one pending approval per organization" constraint, which existed only because Safe hashes bind the nonce.
- **It is cheaper**, with one transaction hash instead of two.

Pattern (A) stays documented for the case where a wallet can only sign whole transactions.

### 4.2 The purchase authorization tree

`buy(investor, amount)` authorizes `investor` first, then moves USDC from the investor to the sale contract. The investor's authorization entry therefore covers this tree:

```
offer-sale.buy(investor, amount)
└── usdc.transfer(investor, offer-sale, amount)
```

Simulation records this tree. Before asking for a signature, the backend checks that the tree's root is the offering's sale contract. A tree rooted at `usdc.transfer` alone would authorize a bare payment tied to no offering.

The sale's call into the allowlist (`consume`) needs no authorization entry. The allowlist authorizes the sale contract as the direct caller.

### 4.3 Signing rules

- **What the signature covers.** The network, a nonce, an expiry ledger and the call tree. It covers no sequence number, fee or resources. Changing any argument of the call invalidates the signature.
- **Expiry.** Each authorization expires at a ledger number. Ledgers close about every 5 seconds. Base has three windows: 5 minutes for wallet investments (about 60 ledgers), 30 minutes for treasury approvals (about 360) and 2 hours for deployment approvals (about 1,440).
- **Resubmission.** The nonce is consumed only when the transaction succeeds, so a signed authorization can be resubmitted until it succeeds or expires.
- **Freeze the entry before collecting signatures.** A recording simulation generates a fresh random nonce and rebuilds the authorization entries each time. Every officer must sign the same nonce, expiry and invocation tree. So the backend freezes the `SorobanAuthorizationEntry` before asking for the first signature, and any later re-simulation runs in enforcing mode with that entry attached unchanged. Only the transaction's resources and fee may change. Taking the entries from a new recording simulation invalidates every signature collected so far.
- **Multisig treasury.** The signers' weights must reach the treasury's medium threshold, which must be set to the quorum ([1](#1-parties-roles-and-keys), threshold setup). Signers and weights are checked when the transaction runs, not when the signature is made. The signature format is in [R3](#r3-multisig-signature-format).
- **Simulate twice.** The first simulation records the authorizations without checking signatures, so it under-counts CPU. After attaching the signatures, re-simulate in enforcing mode.
- **Calls by BWB keys** (the hot key or the platform multisig) use the same mechanism. Under (B), a hot-key call can use source-account credentials, because the hot key is the transaction source.

Payload bytes, nonce storage, the maximum expiry and signature costs are in [R2](#r2-signing-details).

## 5. Flows

Each step names its signer. The per-contract documents list each call's preconditions and errors.

### 5.1 Deploying an offering

**Who deploys.** The platform hot key, a deployer on the Offer factory, creates an offering with one call, `create_offer`, signed and submitted by the backend. The factory deploys the token and the sale contract, wires them and activates the sale contract in that call, so the offering is Active when it returns ([offer-factory.md](offer-factory.md)). The backend's deployment flow is built on this call: `StellarOfferingDeployment` in bwb-tokenization goes from four steps to one and drops the address precomputation. That switch is backend work and not part of L8.

**Why one call.** Soroban runs one top-level contract invocation (one `InvokeHostFunction` operation) per transaction; nested cross-contract calls are unlimited within the budget. Batching, which Base does through the Kernel smart account, needs a contract to do it, and the Offer factory is that contract. One `create_offer` measured 7.1 M of 400 M instructions, 9 of 200 write entries and 2,064 of 16,384 event bytes ([offer-factory.md](offer-factory.md#cost)).

**Addresses are known in advance.** A contract's address is `sha256(XDR(HashIdPreimage::ContractId { networkID, CONTRACT_ID_PREIMAGE_FROM_ADDRESS { address: deployer, salt } }))`. It doesn't depend on the code or the constructor arguments. The deployer here is the Offer factory itself, so the addresses follow from the factory and the salt alone, whoever calls. This replaces Base's prediction from the factory nonce, which breaks when two deployments race.

- **The salt.** The backend passes `salt = sha256("bwb:<offering-id>:offer")`, so the offering identifier alone reproduces it. The network is not in the salt: the address already includes the network ID, and the CLI's name for a network is local configuration that differs between operators.
- **The two addresses.** The factory derives the token's salt as `sha256(salt ‖ "token")` and the sale's as `sha256(salt ‖ "sale")`. `offer_addresses(salt)` returns both, before or after the creation.

**The call.** `create_offer(salt, treasury, metadata, supply, config, caller)`, with the hot key as `caller`. The hot key signs one authorization entry, the call alone with no sub-invocation, and is also the transaction's source. In that call the factory:

1. **Checks the caller** is a deployer (6500). It checks nothing else.
2. **Deploys `offer-token`.** The constructor sets:
   - `admin` and `xfer_admin`: `treasury`, the tokenizer's treasury;
   - `pauser` and `upgrader`: the platform address stored in the factory, the platform multisig;
   - name, symbol, supply and offering URI, from `metadata` and `supply`;
   - the initial holder: the sale's address, which receives the whole supply and is whitelisted automatically; no further accounts are whitelisted.
3. **Deploys `offer-sale`** at that address. The constructor sets:
   - owner: `treasury`;
   - `pauser` and `upgrader`: the stored platform address;
   - the new token, and the payment asset and the allowlist stored in the factory;
   - the terms from `config`: price, cooling-off seconds, minimum success percent.
4. **Grants `sale` to the sale contract** on the allowlist. The factory holds `allocator` there and is the allowlist's direct caller, so this needs no signature of anyone's.
5. **Activates the sale contract.** It checks that the token names it as initial holder (6227), that it holds the whole supply (6204), within `MAX_SUPPLY` (6216), and that it holds `sale` on the allowlist (6219), then moves from Preparing to Active.
6. **Returns `(token, sale)`** and emits `offer_created {salt, token, sale}`, the last event of the call.

If any step fails, the whole call fails and nothing is created. Ownership is final from the constructors, so nothing transfers ownership afterwards. The backend registers the two addresses. The L5 indexer tracks the three factories and sees `offer_created`. The token and the sale contract emit their first events in this same transaction, so the backend reads their addresses from `offer_addresses(salt)` and inserts both into the indexer's tracked-contract tables before it sends `create_offer` ([6.3](#63-ingestion)).

**The distributors.** Each is one more call by the hot key, with no wiring afterwards: `offer-distributor-factory.create(salt, owner, caller)` with `salt = sha256("bwb:<offering-id>:distributor")` and the paying treasury as `owner`, and `offer-holdings-distributor-factory.create(salt, owner, token, caller)` with `salt = sha256("bwb:<offering-id>:holdings_distributor")`, the issuer's treasury as `owner` and the token `create_offer` returned. Each emits `created {salt, distributor}` ([offer-distributor-factory.md](offer-distributor-factory.md), [offer-holdings-distributor-factory.md](offer-holdings-distributor-factory.md)).

**What the factory stores.** The allowlist, the payment asset and the platform address are set by the factory's owner, the platform multisig, and are not passed by the caller. A change reaches only the offerings created after it.

**Requirements on inventory** (decided in L2, ADR 0006). Both are new relative to Base:

- no key ever holds the offering's tokens;
- deployment adds no signature for the tokenizer.

In Base the platform server wallet receives the whole supply at mint, seeds the sale and stays whitelisted on every token forever; and the tokenizer's officers approve the deployment in-app (a Safe hash at threshold, 2-hour window) before the platform wallet runs the batch. Stellar drops both. The token's constructor mints the whole supply straight to the sale contract's address, which the factory computed in the same call, and the sale contract is deployed there before the call ends, so the tokens never sit at an address with no contract. Activation only checks facts. Whether the officers approve in the app before the factory call is a backend and product decision, left to the backend's issue ([11](#11-open-points)).

**Retrying.** A salt is used once: a second `create_offer` with the same salt fails in the host with `Error(Storage, ExistingValue)`, which the simulation shows before anything is sent, and the first offering is left as it was. So a retried call cannot create a second token and sale, and when a response was lost, `offer_addresses(salt)` gives the addresses and a read on them shows whether the creation went through. A failed creation creates nothing and leaves the salt free, so the corrected call uses the same salt. A parameter the token's or the sale's constructor refuses fails as `Error(Context, InvalidAction)`, without the contract's code ([7.2](#72-reading-a-failure)).

**One creation at a time.** Two `create_offer` calls simulated before either lands cannot both succeed. The allowlist keeps each role's members in a numbered list, and granting `sale` writes the next free position, which the simulation fixes in the transaction's footprint. With 7 sales, both simulations declare position 7; the first lands, the second now needs position 8, which it never declared, and fails once included, with its fee charged. Nothing is created and the salt stays free. The backend sends one `create_offer` at a time and waits for its result, or simulates again and resubmits when one fails this way. `create` on the two distributor factories grants no role and has no such limit.

**One-time setup per network** (`scripts/deploy-factories.sh`):

1. Upload the token, sale and two distributor WASMs.
2. Deploy the three factories with their owner, stored values and hashes.
3. The allowlist's admin grants `allocator` to the Offer factory.
4. The owner adds the platform hot key as deployer on each factory.

**Before L8.** The Tranche 1 offerings (`t1-demo-4`, `t1-demo-5`) were deployed by the repository's script, `scripts/deploy.sh`, in four transactions signed by the deployer key (on testnet, the platform hot key): the token and the sale contract at addresses precomputed from the deployer key and `sha256("bwb:<offering-id>:token")` and `sha256("bwb:<offering-id>:sale")` (`scripts/offering-addresses.sh`), then the role grant by the hot key as allocator, then `activate`. If a later step failed, the tokens waited at the sale's address until it was retried with the same salt. The backend registers the addresses the script recorded in [`deployments/testnet.json`](../deployments/testnet.json).

### 5.2 Allowlist

1. **KYC approved, or compliance changes a limit or a status.** The platform hot key, as `allocator`, calls `set_allocations` with the investor's address, the cap in stroops and `enabled`, at most 30 entries per call. Where the cap comes from (the BRL limit converted by the backend, or a separate dollar limit) is pending the team ([11](#11-open-points)). Repeating the same call is safe, and writing a cap never touches usage. Build every write from a fresh read: `set_allocations` writes both `max` and `enabled`, so an entry built from a stale read can re-enable an investor compliance has just disabled.
2. **Before each purchase**, the backend may read `allocation` (cap, flag, this month's usage and the current period in one simulation), `remaining` or `can_invest` instead of reading storage.
3. **Usage is per UTC calendar month** (ADR 0007), **and refunds are per purchase.** The allowlist keeps one usage entry per investor per period; a purchase adds to the current month and a new month starts from zero by itself. Each purchase also leaves a **receipt** in the allowlist, `{amount, period}`, named by the sale contract, the investor and a number: `consume` returns the number (from 0 per sale contract and investor), the sale contract stores it with the purchase, and a refund names one investor's receipt numbers. Each receipt goes back to its own month, once, and only for the sale contract that made it; a second restore of the same receipt fails with 6103. An investor may hold at most 100 live receipts per offering (6107). **There is no monthly reset** and no skip-open-positions rule in the backend. The period formula (`year * 12 + month − 1`) and `current_period()` are in [offer-allowlist.md](offer-allowlist.md#periods); the receipt rule is in [offer-allowlist.md](offer-allowlist.md#receipts). The indexer models usage per `(investor, period)`, and each investor's open receipts per offering, from `allocation_consumed` and `allocation_restored`, which carry the period, the usage after and the receipt number; `receipt(sale, investor, number)` and `receipt_book(sale, investor)` read them.
   - **Two purchases by the same investor in one offering**, both simulated before the first lands, are the one concurrency edge: the second writes one receipt (80 B) more than it simulated and, unless the submitter left a margin on write bytes, fails as a resource error. So does a refund simulated before the same investor's purchase lands, and, because a month's usage is shared across offerings, a refund that empties a month against that investor's purchase in any offering (the usage entry is removed or recreated, which changes write bytes and the refundable fee). The backend re-simulates and resubmits, and reads the receipt number from `allocation_consumed`, never from the simulation. Purchases by different investors never conflict ([offer-allowlist.md](offer-allowlist.md#receipts)).
4. **Disabling an investor** is `set_allocations` with `enabled = false`: it blocks purchases everywhere on Stellar and keeps the history. There is no removal.

### 5.3 Investing

1. The backend simulates `buy(investor, amount)`. `amount` is in stroops and must be an exact multiple of the price; the sale credits what arrives, as Base does.
2. The investor (wallet) or the officers (treasury) sign the authorization ([4](#4-invocation-and-authorization)).
3. The backend submits the transaction under the chosen pattern.
4. **Confirmation.** On Stellar a successful transaction already means `buy` passed: the transaction carries one contract call, and a failed sub-call fails the whole transaction. The backend reads the reserved amounts from the transaction's `purchased` event, as Base reads `TokensPurchased` from the receipt, and the event is what the ledger and the indexer keep. (Base needed the event because a "confirmed" UserOp doesn't prove the inner call passed.) A purchase rejected for eligibility, allocation, supply or the per-investor purchase cap fails the transaction with an error code and emits nothing; the failed transaction and its code are the rejection evidence ([7.3](#73-rejections-as-evidence)). At confirmation the backend stores the full `getTransaction` response, since RPC drops it after about 7 days.

### 5.4 Closing an offering

Buying stops, the cooling-off windows run out, and only then is the offering decided:

| Call | Who | From | To | When |
|---|---|---|---|---|
| `close` | the tokenizer's treasury | Active | Closing | Whenever the tokenizer ends the raise with the minimum sold (6228 below it). The purchase that sells the last token closes buying by itself, with reason `sold_out`. `closed` carries `finalizable_at`. |
| `reopen` | the tokenizer's treasury | Closing | Active | To sell the tokens left; refused once everything is sold (6207). |
| a cooling-off refund | the investor | Closing | Active | When it leaves the offering below its minimum: buying resumes by itself. |
| a tokenizer refund (`refund_purchases`) | the treasury | Closing | Active | The same rule, at the treasury's call. |
| `finalize` | anyone | Closing | Successful | Once `now > last purchase + cooling_off_secs` (`finalizable_at()` and the `closed` event say when; 6214 before). Closing always holds the minimum, `sold × 100 ≥ supply × min_success_percent`, so the outcome is success; the unsold tokens are burned. |
| `cancel` | the tokenizer's treasury | Active or Closing | Failed | Any time in Active; in Closing until `finalize` lands, also after the last window. The only way to Failed, and the way out when `finalize` cannot pass. |

Cooling-off refunds and tokenizer refunds keep working in Closing. A refund there that drops the offering below its minimum puts it back to Active, so buying resumes while there is still time to sell (agreed with the team on 2026-10-22); one that keeps it at or above the minimum leaves it in Closing. So Closing always holds the minimum, and nobody can fail an offering by submitting `finalize` the ledger after a last-second refund: Failed comes only from `cancel`. `cancel` stays possible until `finalize` lands, even after the last window and while a paused token holds `finalize` back (it does while unsold tokens remain to burn): it is the way out when `finalize` cannot pass (sold tokens moved out, 6217; a token left paused while unsold tokens remain to burn), so the treasury can back out of an offering that met its minimum until then (decided in the third L4 audit review, 2026-10-26; flagged in [11](#11-open-points)). An offering that never reaches its minimum stays Active until the treasury cancels it; a fundraising deadline, after which nothing reopens and anyone can end it, is planned separately (#43). One gap remains until the deadline: the investor whose refund decides the minimum can, at the last second of their window, refund, which reopens buying, buy again, and so restart the wait each time the owner closes, at no cost, since their allowlist room comes back with the refund. The backend's job after `close` is to call `finalize` at `finalizable_at()`, with the hot key; no treasury signature is involved. Submitting it on time is what makes the outcome final.

### 5.5 After success

- **Nothing can be undone.** Every window ran out before `finalize`, so no cooling-off refund is possible in Successful. The three Base problems (SCAN-01, NF-04, and a success that stops being true) cannot occur.
- **Release.** Anyone may call `release(investors)`, in batches of at most 30, right after finalize; there is no per-investor wait. It delivers each investor's reserved tokens and ends the reservation.
  - An investor with nothing reserved, or listed twice, is skipped silently.
  - The investors to release are those with a reservation on chain (`purchased` events), not only the backend's confirmed orders. An on-chain buyer missing from the backend's list is never released.
  - A failed token transfer fails the whole call, as in Base.
- **Payout.** The tokenizer's treasury signs one `withdraw_payment(payouts)` call with every recipient and amount, at most 30 legs. In Base the recipients are the issuer, the distributor, the platform and the tokenizer, one `withdrawBrla` each in one Safe batch, with the tokenizer taking the remainder. One call keeps it to one signing ceremony. The total may not exceed `withdrawable()`, which is `raised − withdrawn`: no cap beyond the money there is, since no refund is owed anymore. Repeated withdrawals divide the remainder by the backend's rule.
- **Unsold tokens are burned at finalize**, `balance − sold_tokens` of them, so the supply becomes exactly what was sold and every future per-quota distribution pays only sold quotas. Provisional: it awaits the team's legal answer on retiring unsubscribed quotas; the alternative, sending them to the issuer, is a one-line change ([11](#11-open-points)). `finalize` refuses (6217) if the sale contract holds fewer tokens than it sold, which only `admin_transfer` can cause: the token's `xfer_admin` can move any balance, including the sale contract's, ignoring pause and the whitelist, and the tokenizer's treasury, which holds `xfer_admin`, must never admin-transfer tokens out of a sale contract before finalize or between finalize and release. Before finalize, `finalize` then waits until the tokens are back, and the treasury can also cancel. After finalize there is no cancel, so the releases those tokens were for wait until the treasury returns them. Base's SCAN-02 (tokens locked after a cooling-off in Successful) does not arise.

### 5.6 After failure

Failed is reached only by the treasury's `cancel`.

- **Refunds.** Anyone may call `refund(investors)`: at most 16 investors, and at most 48 event units (2 per investor served, 1 per live purchase), both checked before any transfer, so an over-budget batch moves nothing. Each investor gets their payment back, every receipt of theirs is restored and the reservation ends.
  - **Room is restored per purchase.** The sale contract calls the allowlist's `restore(investor, receipts)` once per investor, with the receipt numbers its reservation holds (at most 20, the allowlist's limit per call). Each receipt goes back to its own month, so a refund across a month boundary succeeds in one call and last month's money never frees this month's room. Base's refund-after-reset failure is gone, and so is its over-restore: a receipt already given back is not found (6103). `restore` checks no role, so a sale contract whose `sale` was revoked still refunds. If the allowlist refuses the restore, which only a fault in the allowlist can cause, the payment still goes back and the sale emits `restore_skipped` with the receipt numbers. Their room stays charged until their months end; the backend can compensate the current month only by raising the investor's cap with `set_allocations` ([offer-sale.md](offer-sale.md#calls)). Receipts and months older than the network's maximum TTL are archived, not gone; the transaction that touches one restores it, so the submitter must simulate a late refund afresh ([9](#9-storage-and-expiry)).
  - An investor with nothing reserved is skipped silently.
  - A failed USDC transfer fails the whole call, as in Base. A typical cause is an investor account that lost its USDC trustline (SAC error 13) or was deauthorized by the USDC issuer, Circle (SAC error 11). The backend leaves that investor out and retries the rest. After a 13 the investor adds the trustline back and the backend retries them; after an 11 only Circle can lift the freeze, and the refund waits on chain. There is no refund to another address, by design: it would let a frozen investor move money Circle has frozen.
- **Tokens back.** The tokenizer's treasury may withdraw the offering's tokens with `withdraw_tokens(to, amount)`, to the address it names.

### 5.7 Cooling-off

The investor signs `cooling_off_refund(investor)` themselves, while the offering is Active or Closing. It returns every purchase still inside its own window, whole purchases only, and older purchases stay in the reservation; the payment goes back and the allowlist room is restored, by receipt, to the months the purchases were charged to, in one `restore` call (an investor holds at most 20 live purchases, the allowlist's limit per call). If the allowlist refuses the restore, the payment still goes back and `restore_skipped` names the receipts. A refund blocked by USDC (11 or 13, as in [5.6](#56-after-failure)) can outlast its window; after that the money follows the offering's outcome. No purchase still open fails with 6212; after the offering is decided the call fails with 6225, and a Failed offering refunds through `refund` instead ([offer-sale.md](offer-sale.md)).

**Tokenizer refund.** The tokenizer's treasury signs `refund_purchases(investor, receipts, caller)`, also while the offering is Active or Closing. It returns the purchases named by receipt number (the `receipt` on each `purchased`), whole, whether or not their windows are still open, to the investor and to nobody else; room is restored the same way. A number the reservation does not hold, or one named twice, fails the whole call (6230); the list takes 1 to 20 (6215). It ends when `finalize` lands. In Closing, like a cooling-off refund, it reopens buying when the offering falls below its minimum. A payment blocked by USDC (11 or 13, as in [5.6](#56-after-failure)) fails the call. The investor's own call is unchanged.

### 5.8 Pause, admin transfer and upgrade

- **Pause.** The tokenizer's treasury and the platform multisig call `pause(caller)` on the token or the sale contract (ADR 0003, flagged for the team). Only the treasury calls `unpause(caller)`. Each call emits `pause_changed` with the caller.
  - A paused token blocks `transfer`, `transfer_from` and `burn`, so release, token withdrawal and the burn inside `finalize` are blocked too, until the treasury unpauses.
  - A paused sale contract blocks purchases, releases and withdrawals: `buy`, `release`, `withdraw_payment`, `withdraw_tokens`. Refunds (`cooling_off_refund`, `refund_purchases`, `refund`) and the decision (`close`, `reopen`, `cancel`, `finalize`) always work. Decided in L4, flagged for the team ([11](#11-open-points)). A paused sale or a paused token holds release; both levers belong to the tokenizer.
- **Admin transfer.** The tokenizer's treasury (`xfer_admin`) moves tokens between any two accounts, even while paused, for court orders, lost keys or estates. It can also move the sale contract's balance ([5.5](#55-after-success), leftover tokens).
- **Upgrade.** The platform multisig first uploads the new Wasm (`UploadContractWasm`, its own transaction), then calls `upgrade` on each contract, one call per contract. The new code takes effect only after the `upgrade` call completes, so the old code emits `upgraded` with the new code hash and the schema version *before* the upgrade (`from_schema_version`). Any data migration runs in a separate, versioned call. Between the two transactions the new code runs against the old schema, so it must read the old layout, or the contract stays paused until the migration lands. Beacon-style updates through CAP-85 (not available in T1) emit no per-instance event.
  - A factory is upgraded by its owner, the platform multisig, with `upgrade(new_wasm_hash)`, which takes no `operator`. It leaves the contracts the factory created untouched. To change what later offerings are built from, the owner calls `set_wasm_hash` on the factory; existing contracts keep their code and are upgraded one by one as above ([offer-factory.md](offer-factory.md#shared-functions)).

## 6. Events

### 6.1 Rules

- **Shape.** Every event has **topics** (its name, then at most 3 more) and **data** (a map of named fields, sorted by name). Four topics is the most the RPC can filter on.
- **Emitter.** Every event carries the address of the contract that emitted it, so an `offer-sale` event identifies its offering. When a sale contract caused an allowlist event, that event names the sale contract.
- **No optional fields.** Every field is always present. The sdk 28 upgrade drops empty optional fields from events, so consumers also treat a missing field and a null field the same.
- **Additive rule.** New fields may appear in an event at any time, and consumers ignore fields they don't know. SEP-41 sets the same rule for token events. A change that would break a consumer gets a new event name instead. Batch limits must leave room for this rule: a new field in a per-investor event grows every batch ([6.4](#64-batch-sizes)).
- **Amounts** are `i128`. Payment amounts are in stroops of the payment asset (USDC, 7 decimals). Token amounts are whole tokens (0 decimals). Events don't repeat decimals; the backend registry holds them per deployment.
- **Timestamps** are ledger close times in seconds.
- **Upgrade event.** Every contract emits `upgraded { new_wasm_hash, from_schema_version }` on upgrade, the factories included. The old code emits it, because the new Wasm takes effect only after the `upgrade` call completes, so the field is the schema version *before* the upgrade; the new version is known once the separate migration call runs ([5.8](#58-pause-admin-transfer-and-upgrade)). Stellar also emits a system event, `executable_update`, which has no version. A beacon-style update through CAP-85 (not available in T1) emits neither per instance.

### 6.2 Events the contracts inherit

The token emits OpenZeppelin 0.7.2's standard events (`transfer`, `mint`, `burn`, `approve`, `paused` / `unpaused`), and so does any contract wherever it uses the library. The role events (`role_granted` / `role_revoked` / `role_admin_changed`) come only from contracts that use OpenZeppelin's access control, which the token doesn't. Every payment, refund and payout also produces a `transfer` event from the USDC contract.

The two `transfer` formats differ. **A consumer of payment events handles transfers with 3 topics (OpenZeppelin) and with 4 (USDC), and data as a bare amount or as a map.** A USDC transfer to a muxed address carries `{amount, to_muxed_id}`, and a transfer to or from the USDC issuer is emitted as `burn` / `mint` instead. The exact shapes are in [R4](#r4-inherited-event-shapes).

### 6.3 Ingestion

The RPC keeps events for about 7 days, on both public RPCs. That is the RPC software's stock default, and another provider may keep more or less. The backend has to ingest continuously from a stored cursor, and can't rely on RPC history. In T2 the L5 indexer takes over this role, so the 7-day constraint is a T1 constraint.

**New contracts come from the factories' events.** `offer_created {salt, token, sale}` on the Offer factory and `created {salt, distributor}` on each Distributor factory name every contract created, with the salt that ties it to its offering. The L5 indexer tracks the three factories. Those events are a record, not the way to start tracking: a contract emits its first events in the transaction that creates it, so the backend inserts each new token and sale contract into the indexer's tracked-contract tables before it sends the creation, with the addresses `offer_addresses(salt)` gives ([offer-factory.md](offer-factory.md#events)).

A filter takes at most 5 contract IDs, and a request takes at most 5 filters. With many offerings, the backend either pages over contract IDs, or filters by topic and keeps only contracts in its registry. Exact limits are in [R7](#r7-network-limits).

### 6.4 Batch sizes

The batch limits come from events, not storage. A transaction may carry at most 16 KB of events, counting the call's return value, and each investor in a batch emits several events:

| Call | Events per investor | Limit per call |
|---|---|---|
| `release` | token `transfer` + `released` | 30 |
| `refund` | USDC `transfer` + `refunded` + one allowlist `allocation_restored` **per live purchase** | 16 investors, within 48 event units (2 per investor served + 1 per purchase) |
| `refund_purchases` | USDC `transfer` + `refunded` + one allowlist `allocation_restored` per receipt | one investor, 20 receipts |
| `set_allocations` | one allowlist event | 30 |
| `restore` (inside a cooling-off refund) | one `allocation_restored` per receipt | 20 receipts of one investor; an investor holds at most 20 live purchases |
| `withdraw_payment` | USDC `transfer` + `payment_withdrawn`, per payout | 30 |
| `distribute` (`offer-distributor`) | asset `transfer` + `distributed`, per payout, and one `distribution_completed` | 30 |
| `claim` (`offer-holdings-distributor`) | asset `transfer` per paid holder, `claim_skipped` per holder it could not pay, and one `claimed` | 50 |

The sizes are measured XDR encodings, pinned by tests ([R5](#r5-event-sizes)). At the limits: `release` 10,680 B, `refund` at most 14,304 B (48 units of 292 B, an investor's two events, 244 + 324 B, fitting in two, plus 8 B per purchase in `refunded`'s receipt list), `withdraw_payment` 12,360 B, `set_allocations` about 7.2 KB, `claim` 12,340 B. The unit rule is checked before any transfer, so an over-budget refund moves nothing. Write entries come next: a full refund writes about 66 (per investor the USDC balance, the reservation, the receipt book and one usage entry per month), a full release 62, against the 200 both networks allow ([R7](#r7-network-limits)); the SDK's bundled table still says 50, which is out of date ([12](#12-risks)). The backend sizes every batch by simulation; the contract's limits are upper bounds.

Each investor keeps their own event so that the backend's ledger can record one leg per account, which is how its `operations` table is shaped. Base's ledger has no intent kind for release, refund or cooling-off today; the backend team adds them.

## 7. Errors

### 7.1 Codes

A failure returns `Error(Contract, #n)`. Each contract has its own block of codes, clear of every OpenZeppelin range ([R6](#r6-error-codes)). The codes themselves are in each contract's document.

An error raised by a contract the call passes through comes back unchanged. So a failed `buy` can carry an allowlist code, a token code, an OpenZeppelin code or a USDC code. The OpenZeppelin codes and the USDC (Stellar Asset Contract) codes the backend will meet are in [R6](#r6-error-codes). The USDC ones that matter in practice are 13 (the investor has no USDC trustline), 11 (the balance was deauthorized by Circle) and 10 (not enough balance).

A missing or invalid signature is not a contract code. It fails as `Error(Auth, …)` at the `require_auth` call, which rolls back the whole transaction: `Error(Auth, InvalidAction)` for a failed authentication, `Error(Auth, InvalidInput)` for an expired signature. For `buy`, the contract checks the investor's signature first, before the state or any amount; only the sale's pause check comes earlier, so a paused sale returns 1000 even to an unsigned call.

### 7.2 Reading a failure

- **Before submitting:** simulation returns the error code. This is where most rejections should be caught.
- **After submitting:** a contract or authorization failure shows in the transaction's result as `INVOKE_HOST_FUNCTION_TRAPPED`. The code is in the transaction's **diagnostic events**, which RPC returns as `diagnosticEventsXdr` when the node keeps them (the public RPCs do today). Explorers show them. Diagnostic events also say which contract raised the error. Two other results mean the declared resources were short, not that the contract rejected the call: `RESOURCE_LIMIT_EXCEEDED` (state drifted since simulation) and `INSUFFICIENT_REFUNDABLE_FEE` (more events or rent than simulated). The backend re-simulates and retries those. Under pattern (A) all of these sit inside `txFEE_BUMP_INNER_FAILED`. Transaction-level failures (`txBAD_SEQ`, `txTOO_LATE`, `txINSUFFICIENT_FEE`, `txBAD_AUTH`) never reach the contract.
- **A factory's creation refused by a constructor** comes back without the constructor's code. The Soroban host hides a constructor's error from the contract that deployed it (soroban-env-host, `lifecycle.rs`), so when the token's or the sale's constructor refuses a parameter, `create_offer` fails with `Error(Context, InvalidAction)`, not with the token's 6007 or 6008 or the sale's 6216. The original code appears only in the diagnostic events of the simulation. Whether the factory should validate parameters itself is an [open point](#11-open-points). A refusal by the allowlist (OpenZeppelin's 2000, when the Offer factory is not an allocator) or by the sale's `activate` (for example 6216 for a supply above `MAX_SUPPLY`) reaches the caller unchanged, since those are ordinary calls. A salt already used fails as `Error(Storage, ExistingValue)` ([offer-factory.md](offer-factory.md#errors)).

### 7.3 Rejections as evidence

Eligibility and allocation rejections emit no event: the transaction fails, lands on the ledger and pays its fee. The evidence for the grant (D2, criterion 2) is the failed transaction's hash plus the documented code:

- `6100 InvestorNotEnabled` for eligibility;
- `6101 AllocationExceeded` for allocation;
- `6207` (over the supply) and `6220` (the investor's 21st live purchase) are the other two purchase rejections. [8.1](#81-the-grants-terms) counts them under allocation rejection; they are extra evidence, not required by D2.

This proof is practical, not consensus-level. Diagnostic events are not part of the ledger's hash, and only nodes that keep them return them.

**The evidence expires on RPC.** RPC keeps transactions, with their diagnostic events, for the same ~7 days as events. After that `getTransaction` answers `NOT_FOUND`, and Horizon keeps only the result code (`trapped`), not the contract code. So the backend captures the full `getTransaction` response (including `diagnosticEventsXdr`) when it confirms a transaction, success or failure, and stores it as the D2 evidence; a hash plus a code can't be re-fetched later. The demonstration script does the same at run time: it records the hash, the explorer link and a screenshot of the code.

The demonstration script at the end of L4 builds these failing transactions with a hand-made *footprint* (the list of ledger entries a transaction declares it will read and write). It must, because simulating a failing call returns no footprint. The footprint has to list every entry read before the failure: the investor's account entry (loaded for the signature check), the nonce entry, the investor's USDC trustline and balance, the sale contract and allowlist instances and their code, the investor's reservation and their allocation entry. Any archived entry must be marked for restoration, or the transaction fails with a footprint or archive error instead of 6100/6101. The simpler route is to simulate the same call against a passing state, reuse its `transactionData` and raise the resources.

## 8. Grant vocabulary and AUM inputs

### 8.1 The grant's terms

| D2 term | Events |
|---|---|
| Issuance | `offer-token` `mint` at construction; `offer-sale` `activated`; `offer-factory` `offer_created`, in the same transaction |
| Allocation | `offer-allowlist` `allocation_set`, `allocation_consumed`, `allocation_restored` |
| Investment | `offer-sale` `purchased` |
| Pause / unpause | `pause_changed` (carries the caller, so it tells the treasury's pause from the platform's) on `offer-token` and `offer-sale`; OpenZeppelin's `paused` / `unpaused` accompany it |
| Cooling-off | `offer-sale` `refunded` with reason `cooling_off` |
| Tokenizer refund | `offer-sale` `refunded` with reason `owner` |
| Closing | `offer-sale` `closed` (reason `owner` or `sold_out`, with `finalizable_at`) with `state_changed` Active → Closing; `reopened` (reason `owner` or `below_minimum`) with Closing → Active |
| Cancellation | `offer-sale` `cancelled` (with `state_changed` → Failed) |
| Refund | `offer-sale` `refunded` with reason `failed` |
| Settlement | `offer-sale` `finalized` (with `burned`), `released` (tokens to the investor) and `payment_withdrawn` (payment to the recipients) |
| Eligibility rejection | failed transaction, code 6100 |
| Allocation rejection | failed transaction, code 6101; also 6207 (over supply) and 6220 (over the purchase cap), see [7.3](#73-rejections-as-evidence) |

### 8.2 What moves value

The AUM query and its definition belong to the team, including questions such as whether money still in escrow counts. These events move value:

| Event | Effect |
|---|---|
| `mint` (token) | Supply created. Held by the sale contract until released. |
| `purchased` | + payment into escrow, + tokens reserved for the investor |
| `refunded` | − payment from escrow, − tokens reserved |
| `finalized` / token `burn` | − unsold tokens: the supply becomes what was sold |
| `released` | Tokens move from reservation to the investor's balance. Escrow is unchanged. |
| `payment_withdrawn` | − payment from escrow, to the recipient |
| `transfer` (token), after release | Holdings change hands: whitelisted transfers, or admin transfers |
| `transfer` (token) out of the sale contract by `admin_transfer` | Tokens leave the sale contract without a sale event ([5.5](#55-after-success), leftover tokens) |
| `tokens_withdrawn` | Tokens leave a failed offering, to the address the owner (the tokenizer's treasury) names |

No event carries personal data: only addresses and amounts.

## 9. Storage and expiry

On Stellar, every piece of contract data has a lifetime, its *TTL* (time to live, counted in ledgers). Data whose TTL runs out is *archived*. Archived data is restored automatically on its next use, at extra cost to that transaction.

| Data | Storage | Where |
|---|---|---|
| Allocation per investor | persistent, one entry per investor | `offer-allowlist` |
| Usage per investor per period | persistent, one entry per `(investor, period)`, written after its month only by a refund, removed at 0 | `offer-allowlist` |
| Receipt book per investor per offering | persistent, one entry per `(sale contract, investor)`: the next number and up to 100 live receipts; kept when empty | `offer-allowlist` |
| Reservation per investor | persistent, one entry per investor with something reserved: totals and up to 20 live purchases by receipt number; removed on release or full refund | `offer-sale` |
| Balance per holder | persistent (OpenZeppelin) | `offer-token` |
| Transfer whitelist, one entry per account | persistent | `offer-token` |
| Roles | persistent (OpenZeppelin) | `offer-allowlist` |
| State, configuration, accounting, powers, the latest purchase's time, pause flag | instance | all |
| A factory's owner, deployers, WASM hashes and stored values | instance | the three factories |
| Authorization nonces, OpenZeppelin allowances and pending admin transfers | temporary | host, `offer-token`, all |

*Persistent* storage keeps one entry per key, each with its own TTL. *Instance* storage is a single entry that lives with the contract. *Temporary* storage is deleted, not archived, when its TTL runs out.

- **The contracts extend** their instance and every entry they touch, on every state-changing call, up to the network maximum once they fall a month below it. The sale's and the allowlist's reads extend nothing; the token's `is_transfer_whitelisted` extends its entry when submitted, and OpenZeppelin's balance and role reads extend theirs. OpenZeppelin extends balances and roles (to 30 and 90 days) but never the instance, so the contracts do it.
- **Role entries on the allowlist.** OpenZeppelin extends a role entry only to 90 days when it reads it, and its role getters do read them, so those views are not rent-free. Every write on the allowlist additionally tops the caller's own role entry up to the maximum (`allocator` on `set_allocations`, `sale` on `consume` and `restore`), and every `grant_role` the entry it grants, so a sale contract that is quiet for months still finds its role alive for a late refund. The other role keys stay on OpenZeppelin's rule ([offer-allowlist.md](offer-allowlist.md#storage-and-expiry)).
- **Old usage months and quiet receipts are left to expire.** The allowlist writes a past month again only on a refund, and an investor's receipt book only when that investor buys or is refunded in that offering, so both archive on their own and storage does not grow. An archived entry is not gone: since protocol 23 the transaction that touches it restores it, so a late refund of an old purchase works provided the submitter simulates the call afresh and submits the footprint simulation returned.
- **There is no backend keep-alive job.** Anyone may extend any entry without permission (`ExtendFootprintTTLOp`), so the team can add one later without contract changes.
- **Testnet data archives quickly.** New persistent entries live about 7 days on testnet against about 120 on mainnet, and temporary entries about 1 hour against about 1 day ([R7](#r7-network-limits)), so idle testnet data archives within days.
- **Persistent structs carry a schema version.** The full TTL policy is L10.

## 10. What the backend registry needs

The Base application's registry knows Stellar mainnet only. For Tranche 1 on testnet it needs:

- **The testnet chain**, identified by its network ID.
- **A USDC currency.** Base's registry has no USDC at all: its currency codes are BRL, BRLA and XLM, its money validator rejects USDC, and settled values are hard-wired to BRL. USDC needs a new currency code with 7 decimals and Money and validator support, not just a deployment entry.
- **The USDC testnet deployment:** its contract ID, its asset code and issuer account, and its 7 decimals.
- **The allowlist** and each offering's token and sale contract, from [`deployments/testnet.json`](../deployments/testnet.json). It holds the allowlist and each offering deployed so far.
- **The three factories:** `offer-factory`, `offer-distributor-factory` and `offer-holdings-distributor-factory`, one each per network, from the same manifest. The backend calls them to create offerings.
- **Per offering created through the factories:** the salt it passed and the addresses the call returned, the token and the sale contract from `create_offer`, each distributor from its `create`. `offer_addresses(salt)` and `distributor_address(salt)` give them again from the salt.

The values are in [R8](#r8-registry-ids). Testnet resets periodically, so these contract IDs change with every redeploy.

## 11. Open points

Decided later. Each one changes this document through the changelog. The first rows are decisions L4 made and the team is asked to confirm; the document describes what is implemented.

| Point | Today (implemented; flagged for the team) | Question for the team | Decided by |
|---|---|---|---|
| **Success only after the last cooling-off window** (the Closing state; supersedes ADRs 0002 and 0004) | `close` (only with the minimum sold) or a sell-out stops buying; `finalize`, by anyone, waits for the last window and declares success; back to Active on a refund below the minimum, or by the owner's `reopen`; Failed only by `cancel` ([5.4](#54-closing-an-offering)). | Is the Closing state the behaviour the team wants, against Base's shape with release and payout guards? (Sent to Mateus on 2026-10-22.) The refund below the minimum was settled in the meeting of 2026-10-22: back to Active while there is time; the deadline that ends that time is #43. | The team (Mateus) |
| **The tokenizer may cancel until finalize lands** | `cancel` works in Closing even after the last window and while a paused token holds `finalize` back (it does while unsold tokens remain to burn); it is the way out when `finalize` cannot pass ([5.4](#54-closing-an-offering)). | Should a tokenizer be able to back out of an offering that met its minimum? If not, `cancel` would be refused after the last window, `reopen` too, and a stuck `finalize` would need another exit. | The team |
| **Unsold quotas are burned at finalize** | `finalize` burns `balance − sold`; the token's `burn` is restricted to the sale contract ([5.5](#55-after-success)). | Is there a legal impediment to retiring quotas nobody subscribed? If so, they go to the issuer instead (a one-line change). | The team (Julia, Matheus) |
| **The platform may pause any offering** (ADR 0003) | The platform multisig holds `pauser` on token and sale contract; only the tokenizer unpauses ([1](#1-parties-roles-and-keys), [5.8](#58-pause-admin-transfer-and-upgrade)). | It is a governance change: does the tokenizer accept that BWB can pause its offering? | The team (Bruno; Matheus for compliance) |
| **What a paused sale contract blocks** | `buy`, `release`, `withdraw_payment`, `withdraw_tokens`; never the investor's exit or the decision ([5.8](#58-pause-admin-transfer-and-upgrade)). | Confirm the scope. | The team |
| **Buying closes by itself on a sell-out** | The purchase that sells the last token moves to Closing ([5.4](#54-closing-an-offering)). Base keeps a sold-out offering open until the owner finalizes. | Confirm. | The team |
| **BRL → USDC cap** (team item 3) | The backend converts the CVM 88 BRL limit into USDC stroops when it writes an allocation, at KYC approval and when compliance changes the limit; nothing is rewritten on a schedule ([3](#3-premises)). | Convert BRL in the backend, or set a separate dollar limit for Stellar? Is the CVM 88 limit shared across chains, given that the Base and Stellar allowlists are separate? Who chooses the price per quota, at what exchange rate, and how is the valuation set? | The team |
| **One payment asset** | The allowlist cap is one number in USDC stroops across offerings ([3](#3-premises)); the sale takes any SEP-41 asset. | If offerings may settle in other assets (BRL stablecoins), the cap needs a per-asset design. | The team |
| Upgrades through CAP-85 | The contracts (sdk 26) upgrade one by one with `update_current_contract_wasm`. The L8 factories have no beacon: a new WASM hash reaches only the contracts created afterwards ([1](#1-parties-roles-and-keys), [5.8](#58-pause-admin-transfer-and-upgrade)). | Should a factory own the executable reference, so one write upgrades every offering? The owner contract then controls every instance, and beacon-style updates emit no per-instance event. | [#82](https://github.com/BWB-Labs/bwb-stellar/issues/82), with the sdk 28 move |
| **Parameter validation in the factory** | The Offer factory checks only its caller. A parameter the token's or the sale's constructor refuses fails `create_offer` with `Error(Context, InvalidAction)`, its code only in the simulation's diagnostic events ([7.2](#72-reading-a-failure)). | Should the factory validate the parameters itself, so the backend gets a contract code? | The team |
| **Officers' approval before a creation** | The hot key creates an offering with no signature from the tokenizer ([5.1](#51-deploying-an-offering)). Base's officers approve the deployment in the app first. | Do the officers approve in the app before the factory call? | The backend and product, with the backend's issue |
| **`create_offer` grants the role and activates** | One call grants `sale` and activates; Base's backend sends those as separate transactions. This reverses the team's answer to Base audit finding NF-06 ([5.1](#51-deploying-an-offering)). | Confirm. Recorded on [#59](https://github.com/BWB-Labs/bwb-stellar/issues/59). | The team |
| Definition of AUM | Inputs listed in [8.2](#82-what-moves-value) | Does money still in escrow count? | The team |
| Custody of each key | Recommendation in [1](#1-parties-roles-and-keys) | | BWB |

## 12. Risks

- **soroban-sdk 26.x is outside the SDK's security window.** The SDK patches only its two newest major versions, which are 27 and 28. The contracts stay on 26.1 because OpenZeppelin 0.7.2, the latest stable release, requires it. The no-optional-fields rule and the versioned persistent structs keep the move to sdk 28 cheap.
- **Mainnet runs protocol 29 and testnet 30** (2026-11-13). Network settings quoted here were read live on 2026-10-02 and re-read on 2026-10-06, the per-transaction limits again on 2026-11-13, and can change by network vote. Protocol constants change only with a protocol upgrade, and RPC defaults vary by provider ([R7](#r7-network-limits)). The current values are at [lab.stellar.org/network-limits](https://lab.stellar.org/network-limits).
- **USDC is `AUTH_REVOCABLE`.** Circle's issuer account (mainnet and testnet) has `auth_revocable` set and clawback disabled. The Stellar Asset Contract applies issuer authorization to contract balances too, so Circle can deauthorize the sale contract's own USDC balance, not just an investor's. Refunds, cooling-off and payouts then fail with `Error(Contract, #11)` until it is reauthorized. Clawback is disabled today.
- **The yield plan may press on the single-payment-asset premise.** The kickoff's option (a) for yield lets an offering pick an already-yielding token as its payment asset. The global cap in USDC stroops can't mix assets ([3](#3-premises)). Whether "swap de token" means paying with a yield token or swapping into USDC is pending André, Ariel and Matheus; confirm with Bruno.
- **Closed on 2026-11-13: mainnet's per-transaction limits are the testnet's.** `stellar network settings` on both networks gives 200 write entries, 200 disk-read entries, 400 footprint entries, 400 M instructions and 16,384 B of events. The risk recorded here in 1.0 was that soroban-sdk 26.1's test host enforces 50 write entries and 100 footprint entries as mainnet's values; that table is out of date, not the network stricter. The measuring tests still lift the host's check and assert the documented values, and the backend still sizes every batch by simulation ([6.4](#64-batch-sizes)).
- **Dropping `snapshot` removes Base's planned NF-03 mitigation.** The audit response relies on `snapshot()` / `balanceOfAt()` as the record-date mechanism for holdings distributions, to be wired before any investor wallet is whitelisted. The Base app never calls them and the Stellar token has none. The holdings distributor delivered in L7 has no record date: it follows Base and accepts the risk, which the whitelist narrows to the token's forced transfer and to a whitelisted account that passes quotas on, of which there is none today ([offer-holdings-distributor.md](offer-holdings-distributor.md#quotas-that-move-after-a-claim)).

---

## Reference

Low-level material the decision sections point to. Read it when implementing, not to review the design.

### R1. Stellar terms

| Term | Meaning here |
|---|---|
| Stroop | The base unit of a 7-decimal Stellar amount. 1 USDC = 10,000,000 stroops. All payment amounts in this interface are USDC stroops. |
| Ledger | Stellar's block. One closes about every 5 seconds. Expiries and TTLs are counted in ledgers. |
| Source account | The account that submits a transaction, pays its fee and consumes one of its sequence numbers. |
| Authorization entry | A signed approval, attached to a transaction, for one contract call and the sub-calls it makes (its *invocation tree*), with fixed arguments. It lets an account other than the source authorize a call. |
| Simulation | Running a transaction against current ledger state through RPC without submitting it. It returns the result or error code, the authorizations the call needs, the footprint and the resource fee. It is also how the backend calls read functions. |
| Footprint | The ledger entries a transaction declares it will read and write. Simulation normally fills it in. |
| Fee-bump | An outer transaction that wraps an already signed inner transaction so that a different account pays the fee. |
| TTL, archival | Each contract data entry lives for a number of ledgers (its TTL). When that runs out the entry is archived, and its next use restores it at extra cost. |
| Persistent / instance storage | Persistent storage holds one entry per key, each with its own TTL. Instance storage is one entry tied to the contract. |
| Muxed address | An account address plus a 64-bit ID, used to tag sub-accounts under one account. Token rules apply to the underlying address; the ID shows in events as `to_muxed_id`. |
| Medium threshold | A native Stellar account's signer-weight threshold for medium operations. Soroban authorization checks it. |
| Diagnostic events | Debug events a node may record for a transaction. They are not part of the ledger hash. |
| XDR | Stellar's binary encoding for transactions, ledger entries and hashes. |
| SEP-41 | Stellar's standard token interface. |

### R2. Signing details

- **Payload.** The investor signs `sha256` of the XDR `HashIdPreimage::SorobanAuthorization { networkID, nonce, signatureExpirationLedger, invocation }`. It has no sequence number, fee or resources in it.
- **Expiry.** The authorization's `signatureExpirationLedger`. Base's three windows map to about 60 ledgers (5 minutes, wallet investments), 360 (30 minutes, treasury approvals) and 1,440 (2 hours, deployment approvals). The maximum is about 180 days.
- **Nonce.** Any `i64`, consumed only when the transaction succeeds. Each authorization writes a temporary nonce entry that lives until the expiry ledger, with rent paid by the submitter. Keep expiries short (for example 360 ledgers) to keep that rent low; a 180-day expiry pays 180 days of rent.
- **Simulation cost.** Each signature costs about 0.42 M instructions, against 400 M per transaction.

### R3. Multisig signature format

For a native multisig treasury (a Stellar account with several signers), the signature is a list of `{public_key, signature}`:

- sorted strictly by public key;
- at most 20 entries (a host constant);
- every signer must belong to the account, and a listed signer with weight 0 is rejected;
- the signers' weights must reach the treasury's medium threshold, so that threshold must be set to the quorum: a new account has thresholds of 0, which lets one signer authorize everything ([1](#1-parties-roles-and-keys), threshold setup);
- signers and weights are checked when the transaction runs, not when the signature is made.

This format is for native accounts only. If a treasury is an OpenZeppelin smart account instead (the fallback kept from the Bruno call), it signs by that contract's own rule.

### R4. Inherited event shapes

From OpenZeppelin 0.7.2, wherever the library is used. `offer-token` emits the first five; the role events come only from contracts with OpenZeppelin access control:

| Event | Topics | Data |
|---|---|---|
| `transfer` | `transfer`, from, to | the amount as a bare `i128` |
| `transfer` to a muxed address | `transfer`, from, to | `{amount, to_muxed_id}` |
| `mint` | `mint`, to | `{amount}` |
| `approve` | `approve`, owner, spender | `{amount, live_until_ledger}` |
| `paused` / `unpaused` | `paused` / `unpaused` | `{}` |
| `role_granted` / `role_revoked` | name, role, account | `{caller}` |
| `role_admin_changed` | name, role | `{new_admin_role, previous_admin_role}` |
| `admin_transfer_initiated` | name, current_admin | `{live_until_ledger, new_admin}` |
| `admin_transfer_completed` | name, new_admin | `{previous_admin}` |

The USDC asset contract emits differently:

| Event | Topics | Data |
|---|---|---|
| `transfer` | `transfer`, from, to, `USDC:G…` | the amount as a bare `i128` |
| `transfer` to a muxed address | `transfer`, from, to, `USDC:G…` | `{amount, to_muxed_id}` |
| `mint` / `burn` | a transfer from or to the USDC issuer account is emitted as `mint` / `burn`, not `transfer` | |

The last row matters only if a payout ever targets the issuer account itself.

### R5. Event sizes

A transaction may carry at most 16,384 bytes of events, including the call's return value and excluding diagnostic events and events from failed sub-calls. Sizes measured by encoding each `ContractEvent` as XDR (`i128` and address fields are fixed width, so the values don't matter); every row is pinned by a test:

| Event | Size |
|---|---|
| OpenZeppelin `transfer` (token) | 168 B |
| USDC `transfer` | 244 B (240 B in the test environment, whose asset code is shorter) |
| `purchased` | 404 B |
| `released` | 188 B |
| `refunded` `{paid, raised, reason, receipts, sold_tokens, tokens}` | 336 B with one receipt (`cooling_off`), 332 B (`failed`, `owner`); 8 B per further receipt |
| `payment_withdrawn` | 168 B |
| `distributed` (3 topics) `{amount, asset}` | 260 B to a classic account, 256 B to a contract |
| `distribution_completed` `{asset, count, total}` | 252 B |
| `claimed` `{count, total}` | 140 B |
| `claim_skipped` (2 topics) `{}` | 132 B to a classic account, 128 B to a contract |
| `allocation_restored` (3 topics) `{amount, consumed, period, receipt}` | 292 B |
| `allocation_consumed` (3 topics) `{amount, consumed, period, receipt}` | 292 B |
| `allocation_set` `{caller, enabled, max}` | 240 B |

Per call:

| Call | Events per investor | Per investor | Limit | Total at the limit | Margin |
|---|---|---|---|---|---|
| `release` | token `transfer` + `released` | 356 B | 30 | 10,680 B | 35% |
| `refund` | USDC `transfer` + `refunded` + `allocation_restored` **per live purchase** | 568 B + 300 B per purchase | 16 investors, 48 units of 292 B | at most 14,304 B | 13% |
| `restore` (inside a cooling-off refund) | one `allocation_restored` per receipt | 292 B per receipt | 20 | 5,840 B | 64% |
| `set_allocations` | one allowlist event | 240 B | 30 | about 7.2 KB | 56% |
| `refund_purchases` | USDC `transfer` + `refunded` + `allocation_restored` per receipt | 568 B + 300 B per receipt | one investor, 20 receipts | 6,568 B | 60% |
| `withdraw_payment` | USDC `transfer` + `payment_withdrawn`, per payout | 412 B | 30 | 12,360 B | 25% |
| `distribute` | USDC `transfer` + `distributed`, per payout; `distribution_completed` once | 504 B, plus 252 B once | 30 | 15,372 B | 6% |
| `claim` | USDC `transfer` per paid holder (a skipped holder's `claim_skipped` is smaller); `claimed` once | 244 B, plus 140 B once | 50 | 12,340 B | 25% |

The refund unit rule holds because an investor's own two events (568 B before the receipt list) weigh less than two units (584 B); each purchase then adds 8 B to that list beyond its own unit, so a call's events can pass 292 B × 48 by at most 8 B per purchase: 14,304 B in the heaviest batch (3 × 568 B + 42 × 300 B), which a test measures. The margins leave room for the additive rule ([6.1](#61-rules)). `distribute` is the exception: its 30 is a cap accepted with little room, because going over the limit fails the call in simulation and loses nothing, and a field added to `distributed` lowers the cap in the same release ([offer-distributor.md](offer-distributor.md#calls)).

### R6. Error codes

Each contract's block:

| Contract | Block |
|---|---|
| `offer-token` | 6000–6099 |
| `offer-allowlist` | 6100–6199 |
| `offer-sale` | 6200–6299 |
| `offer-distributor` | 6300–6399 |
| `offer-holdings-distributor` | 6400–6499 |
| `factory-core`, shared by the three factories | 6500–6599: 6500 `NotDeployer`, 6501 `WasmHashNotSet`, 6502 `UnknownWasmName` |
| `offer-factory` | 6600–6699, kept; no code of its own today |
| `offer-distributor-factory` | 6700–6799, kept; no code of its own today |
| `offer-holdings-distributor-factory` | 6800–6899, kept; no code of its own today |

OpenZeppelin codes the backend will meet:

| Code | Name | Meaning |
|---|---|---|
| 100 | `InsufficientBalance` | the sender doesn't hold enough |
| 101 | `InsufficientAllowance` | `transfer_from` beyond the allowance |
| 103 | `LessThanZero` | negative amount |
| 1000 | `EnforcedPause` | the contract is paused |
| 1001 | `ExpectedPause` | unpausing a contract that isn't paused |
| 2000 | `Unauthorized` | the caller lacks the role (contracts with OpenZeppelin access control) |
| 2007 | `RoleNotHeld` | revoking a role the account doesn't hold (same) |

`offer-token`, `offer-sale` and the two distributors never return 2000 or 2007: a signed but wrong caller gets the power's own code, 6003–6006 on the token, 6222–6224 on the sale, 6300–6302 on the distributor and 6400–6402 on the holdings distributor ([offer-token.md](offer-token.md#errors), [offer-sale.md](offer-sale.md#errors), [offer-distributor.md](offer-distributor.md#errors), [offer-holdings-distributor.md](offer-holdings-distributor.md#errors)). `offer-allowlist` returns them unchanged, and 2000 also for a non-admin operator on `upgrade` ([offer-allowlist.md](offer-allowlist.md#errors)); a sale contract whose `sale` was revoked surfaces 2000 from `buy`, and an Offer factory that does not hold `allocator` surfaces it from `create_offer`. The factories return no OpenZeppelin code of their own: a signed caller that is not a deployer gets 6500, and an owner function signed by anyone but the owner fails at authorization ([offer-factory.md](offer-factory.md#errors)).

USDC (Stellar Asset Contract) codes the backend will meet. They come back unchanged as `Error(Contract, #n)` and don't collide with the blocks above:

| Code | Name | Meaning | Backend action |
|---|---|---|---|
| 8 | `NegativeAmountError` | negative amount | a backend bug |
| 10 | `BalanceError` | the sender doesn't hold enough USDC | the investor's `buy` fails; retry when funded |
| 11 | `BalanceDeauthorizedError` | the balance was deauthorized by the USDC issuer (Circle) | leave the account out of the batch; if it is the sale contract's balance, see [12](#12-risks) |
| 13 | `TrustlineMissingError` | the account has no USDC trustline | leave the investor out of the batch until the trustline is back |

### R7. Network limits

Read live on 2026-10-02 and re-read on 2026-10-06 under protocol 29; the per-transaction limits were re-read on mainnet and testnet on 2026-11-13 and are the same on both ([12](#12-risks)). Three kinds of limit, which change in different ways.

**Network settings** (changed by validator vote):

| Limit | Value |
|---|---|
| Ledger close time | about 5 seconds |
| Events per transaction | 16,384 bytes, including the return value |
| Instructions per transaction | 400 M |
| Write entries per transaction | 200 (read 2026-10-20) |
| Footprint entries per transaction | 400 (read 2026-10-20) |
| Disk-read entries per transaction | 200 (read 2026-10-20) |
| Write bytes per transaction | 132,096 (read 2026-10-20) |
| Size of one contract data entry | 65,536 bytes (read 2026-10-20) |
| Authorization expiry (`max_entry_ttl`) | 3,110,400 ledgers, about 180 days |
| Minimum lifetime of a new persistent entry | mainnet 2,073,600 ledgers, about 120 days; testnet 120,960, about 7 days |
| Minimum lifetime of a new temporary entry | mainnet 17,280 ledgers, about 1 day; testnet 720, about 1 hour |

**Protocol constants** (change only with a protocol upgrade):

| Limit | Value |
|---|---|
| Multisig signature entries | at most 20 (`MAX_ACCOUNT_SIGNATURES`) |
| Top-level invocations per transaction | 1 (`InvokeHostFunction` must be the only operation) |

**RPC defaults** (software and operator configuration; another provider may differ):

| Limit | Value |
|---|---|
| RPC event retention | 120,960 ledgers, about 7 days, on both public RPCs |
| RPC transaction retention (`getTransaction`, with diagnostic events) | the same 120,960 ledgers; `NOT_FOUND` afterwards |
| RPC event filter | at most 5 contract IDs per filter, 5 filters per request, 1–4 topic segments |
| `diagnosticEventsXdr` | returned only when the node enables diagnostic events; the public RPCs do today |

### R8. Registry IDs

- **Testnet network ID:** `cee0302d59844d32bdca915c8203dd44b33fbb7edc19051ea37abedf28ecd472`, the SHA-256 of `Test SDF Network ; September 2015`. The registry uses it as the chain's id.
- **USDC on testnet:**
  - contract `CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA`;
  - asset `USDC:GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5`;
  - 7 decimals.
- **Offerings, the allowlist and the three factories:** [`deployments/testnet.json`](../deployments/testnet.json). These IDs change with every testnet redeploy.

## Changelog

**1.3, 2026-12-04.** The factories delivered (L8): `offer-factory`, `offer-distributor-factory` and `offer-holdings-distributor-factory`, on a shared library, `factory-core`. Changes here:

- **An offering in one call.** The platform hot key calls `create_offer(salt, treasury, metadata, supply, config, caller)` on the Offer factory, which deploys the token and the sale contract, mints the supply to the sale contract, grants it `sale` on the allowlist and activates it; nothing is created if any step fails. Each distributor is one `create` on its Distributor factory. Three factories instead of Base's four, since the token and the sale contract each need the other's address at construction. Section 5.1 is rewritten; the T1 script's four transactions are kept as history ([5.1](#51-deploying-an-offering), [offer-factory.md](offer-factory.md)).
- **Roles:** each factory's `owner` is the platform multisig, one stored address with no transfer function; `deployer` is the platform hot key and can only create. No pauser and no separate upgrader on a factory. The Offer factory holds `allocator` on the allowlist, granted once per network by the admin ([1](#1-parties-roles-and-keys)).
- **Salts:** the backend passes `sha256("bwb:<offering-id>:<role>")` with role `offer`, `distributor` or `holdings_distributor`. The Offer factory derives the token's and the sale's salts from it. A used salt fails as `Error(Storage, ExistingValue)`; `offer_addresses(salt)` and `distributor_address(salt)` give the addresses again.
- **Stored in the factory, not passed:** the allowlist, the payment asset and the platform address that becomes `pauser` and `upgrader` of every contract created. A change reaches only later creations. `set_wasm_hash` likewise; there is no beacon, and the fleet upgrade through CAP-85 moves to [#82](https://github.com/BWB-Labs/bwb-stellar/issues/82) ([11](#11-open-points)).
- **Events:** `offer_created {salt, token, sale}` and `created {salt, distributor}` carry only the salt and the new addresses; the L5 indexer tracks the factories ([6.3](#63-ingestion)).
- **Errors:** block 6500–6599 shared by the factories (6500 `NotDeployer`, 6501 `WasmHashNotSet`, 6502 `UnknownWasmName`); 6600, 6700 and 6800 kept for the three factories, which have no code of their own today. A constructor's refusal reaches the caller as `Error(Context, InvalidAction)`, its code only in the diagnostic events, because the host hides it from the deploying contract; this deviates from the L8 spec, which expected the original code ([7.2](#72-reading-a-failure), [R6](#r6-error-codes)).
- **Open points:** parameter validation in the factory, the officers' approval before a creation, and `create_offer` granting the role and activating (against the team's answer to NF-06) are added; the CAP-85 point moves to #82 ([11](#11-open-points)).
- **Not in this version:** the backend switch in bwb-tokenization (`StellarOfferingDeployment` from four steps to one call).

**1.2, 2026-11-26.** `offer-holdings-distributor` delivered (L7). Changes here:

- **A holdings distributor per offering**, tied to the offering's token and one payment asset. The issuer's treasury, its owner, calls `deposit(amount, caller)`, which pulls the money from the owner's account and raises a per-quota counter without touching any holder. Anyone calls `claim(holders)` for up to 50 holders; each is paid its quota balance times the counter, less what it was already paid ([offer-holdings-distributor.md](offer-holdings-distributor.md)).
- **The issuer has a role on a contract** for the first time: it owns its offering's holdings distributor, because the return money is its own ([1](#1-parties-roles-and-keys)).
- **The backend relays the claims** after each deposit, for every account holding quotas, and reads `claim_skipped` to learn who was left out: an account on the token's whitelist, or a holder the payment asset refused (no trustline, a frozen balance). A skipped holder's share stays in the distributor and a later claim pays it.
- **A paid holder has no event of the distributor's.** The payment asset's `transfer` from the distributor's address to the holder is the record; `claimed {count, total}` closes each call ([6.4](#64-batch-sizes)).
- **`withdraw(asset, amount, caller)`** sends any balance to the owner's own account and nowhere else, unclaimed returns included, as Base's `withdrawTokens` can.
- **Errors:** block 6400–6499 ([R6](#r6-error-codes), [offer-holdings-distributor.md](offer-holdings-distributor.md#errors)).
- **Quotas that move after a claim:** the balance is read when the claim runs and the record is per account, as on Base. No `admin_transfer`, and no quotas out of a whitelisted account other than a `release`, after an offering's first deposit without checking the claims of the accounts involved ([offer-holdings-distributor.md](offer-holdings-distributor.md#quotas-that-move-after-a-claim)).

**1.1, 2026-11-13.** `offer-distributor` delivered (L6), the first Tranche 2 contract. Changes here:

- **A distributor per offering.** The owner sends an id, an asset and at most 30 payouts, and `distribute` moves each amount from the owner's account straight to its recipient in that one call. The contract needs no balance, unlike Base's `TokenDistributor`, which is funded first and pays from its own balance: a Stellar transaction carries one contract call, so Base's two steps would leave money parked between two transactions (ADR 0009). Every recipient is paid or nobody is.
- **A balance sent to the distributor by mistake** can be taken by the owner into its own account, and nowhere else, with `rescue(asset, amount, caller)`, the only call that moves money the contract holds; it emits `rescued`, refuses an amount that is not positive (6305), and is signed as the call alone (added 2026-11-16, `offer-distributor` 0.3.0; [offer-distributor.md](offer-distributor.md#a-stray-balance)).
- **An id is paid at most once** (6307). The backend chooses the 32-byte id as a hash of its own record; a correction is a new distribution with a new id; `is_paid(id)` answers whether a call went through.
- **Powers** are stored addresses as on the token and the sale: `owner` (the treasury that pays, chosen at deploy), `pauser` and `upgrader` (the platform multisig). A paused distributor blocks `distribute` only ([1](#1-parties-roles-and-keys)).
- **Events:** `distributed` per payout after the asset's `transfer`, then `distribution_completed`; both carry the id as a topic. Sizes measured and pinned: 260 B and 252 B. A full distribution emits 15,372 B, a cap accepted with less room than the other batches ([6.4](#64-batch-sizes), [R5](#r5-event-sizes)).
- **Errors:** block 6300–6399 ([R6](#r6-error-codes), [offer-distributor.md](offer-distributor.md#errors)). A payout to the distributor itself or to the asset's own contract is refused (6306), since either would strand the amount.
- **What the treasury signs.** The backend builds or checks the authorization tree of a distribution, the root and one `transfer` on the named asset per payout, and never passes on a tree as a simulation recorded it; a corrected list that replaces an unsent one keeps its id ([offer-distributor.md](offer-distributor.md#authorization)).
- **Network limits re-read.** Mainnet's per-transaction limits are the testnet's, so the risk about the SDK's stricter table is closed; testnet is on protocol 30 ([12](#12-risks), [R7](#r7-network-limits)).
- **Not in this version:** wiring the sale to the distributor or restricting where a raise may go ([#57](https://github.com/BWB-Labs/bwb-stellar/issues/57)); which contract pays returns to investors ([#60](https://github.com/BWB-Labs/bwb-stellar/issues/60)); deploying a distributor with each offering, which waits for the L8 factory.

**1.0, 2026-10-22.** `offer-sale` delivered (L4). Its document now describes the deployed contract, and Tranche 1's three contracts are complete. Changes here:

- **A Closing state, and success only after the last cooling-off window.** `close` (owner) or the purchase that sells the last token stops buying; the offering waits in Closing while the windows run out; `finalize`, by anyone, then declares it Successful. In Successful nothing can be undone, so release is immediate and open, the payout is uncapped, and the draft's release guard and withdrawal cap (ADRs 0002 and 0004) are superseded. a cooling-off refund that leaves the offering below its minimum returns it to Active, and so does the owner's `reopen`; `cancel` works in Active and Closing; `mark_failed` is gone ([5.4](#54-closing-an-offering), [5.5](#55-after-success), [11](#11-open-points)).
- **Unsold tokens are burned at finalize** (provisional, pending legal). `offer-token` 0.2.0: `burn` works for the initial holder on its own balance, 6002 for everyone else; `InitialHolder` stored; a `burn` event; the "no burn" premise is gone ([3](#3-premises), [5.5](#55-after-success)).
- **Refunds restore by receipt number.** A failed offering's `refund` gives back each investor's reservation receipts in one `restore`. The refund batch is 16 investors within 48 event units; an investor holds at most 20 live purchases per offering (6220), the allowlist's limit per `restore` ([5.6](#56-after-failure), [6.4](#64-batch-sizes)). `offer-allowlist` 0.6.0 is L3's code: 0.5.0 added `restore_all` for the refund, and the second audit removed it, because it restored the whole receipt book, including receipts a refused restore had left behind, so its events could outgrow the refund's budget and give room back twice. The testnet allowlist still runs 0.5.0, and the testnet sale contracts, built before the audits, call `restore_all` in `refund`: upgrade them before the allowlist (README, upgrade order).
- **Cooling-off** per purchase, whole purchases, in Active and Closing, one `restore` per request; 6212 when nothing is still open, 6225 once the offering is decided ([5.7](#57-cooling-off)).
- **Sale powers are stored addresses** (`owner`, `pauser`, `upgrader`), as on the token; the sale has no OpenZeppelin roles. Pause is implemented on the sale with the platform as `pauser`; a paused sale blocks `buy`, `release`, `withdraw_payment` and `withdraw_tokens` ([1](#1-parties-roles-and-keys), [5.8](#58-pause-admin-transfer-and-upgrade)).
- **No hard cap**: `supply × price` is the ceiling; 6208 is unused. `buy` keeps Base's shape and credits what arrives. Anyone activates ([3](#3-premises), [5.1](#51-deploying-an-offering)).
- **Events:** `closed` (with `reason` and `finalizable_at`), `reopened` (with `reason`), `finalized {burned}`, `restore_skipped {receipts}`; `purchased` carries `receipt` and `at`; `marked_failed` is gone. Sizes measured and pinned: token `transfer` 168 B, `released` 188 B, `payment_withdrawn` 168 B, `purchased` 404 B ([R5](#r5-event-sizes)).
- **Errors:** 6220 `TooManyPurchases`, 6221 `NotClosing`, 6222–6224 for the powers, 6225 `NotOpen`, 6226 `InvalidRecipient`, 6227 `NotInitialHolder`, 6228 `BelowMinimum`, 6229 `DuplicateReceipt`, 6230 `UnknownReceipt`; 6208, 6210, 6211 unused ([offer-sale.md](offer-sale.md#errors)).
- **Audit fixes (2026-10-23).** `activate` checks the token names the sale contract as its initial holder (6227); a payout leg to the sale contract itself fails (6226) and an overflowing total with 6218; `buy` re-checks the supply against what arrived; `cooling_off_secs` is capped at one year; refunds pay even when the allowlist refuses the restore and emit `restore_skipped`; a duplicate in a refund list is charged once; `preview_tokens` refuses zero ([5.4](#54-closing-an-offering), [5.6](#56-after-failure), [offer-sale.md](offer-sale.md)).
- **Second audit (2026-10-26).** `close` requires the minimum (6228), so Closing always holds it, `finalize` always leads to Successful and `finalized_failed` is gone: Failed comes only from `cancel`. `reopen` is refused once everything is sold (6207). `refund` restores the reservation's receipts by number instead of `restore_all`; `restore_skipped` carries the receipt numbers. `activate` refuses a supply over `i128::MAX / 100` (6216). `closed` carries `finalizable_at` ([5.4](#54-closing-an-offering), [5.6](#56-after-failure), [offer-sale.md](offer-sale.md)).
- **Third audit (2026-10-26).** The second audit also refused `cancel` in Closing after the last window; that is withdrawn. `reopen` then `cancel` went around it, and it took away the only exit when `finalize` cannot pass. The treasury may cancel until `finalize` lands, an accepted risk flagged in [11](#11-open-points). For indexers: `closed` events emitted by earlier code lack `finalizable_at`, and earlier code may emit `finalized_failed`, which no longer exists.
- **Fourth audit (2026-10-26).** `buy` refuses a receipt number the reservation already holds (6229), so an allowlist fault cannot overwrite a live purchase. Docs: the outcome is fixed when `finalize` lands; the treasury, not the backend, is bound by the rule on admin transfers; refused restores fill the allowlist's receipt book.
- **Accounting renamed (2026-10-27).** The sale's `Totals` struct is `SaleAccounting`, its read `totals()` is `accounting()`, and its storage key `Totals` is `Accounting`. The storage layout changed: a 0.1.0 sale contract cannot be upgraded to this code without a migration, and the testnet demo offerings are redeployed from it instead. `schema_version` stays 1 until mainnet: layouts change freely on testnet before then.
- **Tokenizer refund (2026-12-18).** `refund_purchases(investor, receipts, caller)`: the owner undoes chosen purchases of one investor in Active or Closing, with no window (6230 for a receipt the reservation does not hold). `refunded` gains `receipts` for every reason and the reason `owner`. No storage change. `offer-sale` goes to 0.3.0, so `binver` tells this code from the 0.2.0 on testnet. `refunded` events emitted by earlier code lack `receipts`, so an indexer treats the field as optional ([5.7](#57-cooling-off), issue #93).
- **Fifth audit (2026-10-26).** `offer-sale` goes to 0.2.0, so `binver` tells the audited code from the 0.1.0 on testnet. Docs: §5.1 lists `activate`'s four checks; §7.1 notes the pause check comes before `buy`'s signature check; §9 says only state-changing calls extend storage; a paused token holds `finalize` back only while unsold tokens remain to burn.
- **Open points** rewritten: the decisions L4 made are listed for the team's confirmation; batch sizes, batch behaviour and who activates are closed ([11](#11-open-points)). A new risk: the SDK's bundled mainnet limits (50 write entries) against the testnet settings quoted here ([12](#12-risks)).

**0.8, 2026-10-19.** Per-purchase receipts on `offer-allowlist` (L3). The team decided cooling-off is per purchase, and refunding by `(period, amount)` let one sale contract restore twice, or more than it consumed, whenever another purchase covered it (audit finding A). Changes here:

- **Receipts:** `consume(investor, amount, caller)` now returns a receipt number instead of the period. Numbers count from 0 per sale contract and investor; the allowlist keeps `{amount, period}` under `(sale contract, investor, number)` in one receipt book per sale contract and investor, which is kept when it empties so numbers are never reused. `restore(investor, receipts, caller)` replaces `restore(investor, entries, caller)`: 1 to 20 whole receipts of one investor under the calling sale contract; each goes back to its own month once and is removed. A usage entry restored to 0 is removed ([5.2](#52-allowlist), [5.6](#56-after-failure), [5.7](#57-cooling-off)).
- **No shared key per purchase:** a purchase touches only its own investor's entries, so purchases by different investors in the same offering never conflict; a per-sale counter would have made a purchase simulated before another investor's landed fail with a footprint error. The same investor's two purchases simulated together are the remaining edge ([5.2](#52-allowlist)).
- **Getters** `receipt(sale, investor, receipt)` and `receipt_book(sale, investor)`.
- **Events:** `allocation_consumed` and `allocation_restored` gain `receipt` (292 B each); one `allocation_restored` per receipt, in list order ([R5](#r5-event-sizes)).
- **Errors:** 6103 is renamed `ReceiptNotFound` (unknown, already restored or repeated receipt, or an investor the sale contract never sold to); 6104 also covers more than 20 receipts; new 6107 `TooManyReceipts` at 100 live receipts per investor per offering; 6106 `InvalidPeriod` is left for a ledger time whose period doesn't fit a `u32`; 6102 no longer covers restore amounts, since `restore` takes none, and also names two states the contract never reaches (an investor out of receipt numbers, a receipt its usage no longer covers).
- **Restore needs no role:** `restore` requires the caller's authorization instead of `sale`. A caller only finds receipts it created while holding `sale`, so revoking `sale` (by the platform or a leaked hot key) stops a sale contract's purchases but never its refunds. Accepted in exchange: revocation no longer freezes a compromised sale contract's restores; the bound and the remedies are in [offer-allowlist.md](offer-allowlist.md#roles) ([1](#1-parties-roles-and-keys)).
- **Batches:** `restore` takes at most 20 receipts of one investor and writes at most 21 entries; the refund batch is sized in L4 against the transaction limits ([6.4](#64-batch-sizes), [11](#11-open-points)).
- **Network limits re-read** on 2026-10-20: 200 write entries and 400 footprint entries per transaction, not the 50 and 100 that 0.7 quoted; with them, events bind the refund batch first ([R7](#r7-network-limits)).
- **Handed to L4:** the sale contract stores each purchase by investor and receipt number; `cooling_off_refund` restores every receipt still inside its own window; when tokens are released now that each purchase has its own window; the failed-offering refund loops over investors, one `restore` each; whether to cap purchases per investor below the allowlist's 100 ([offer-sale.md](offer-sale.md)).

**0.7, 2026-10-15.** `offer-allowlist` delivered (L3). Its document now describes the deployed contract. Changes here:

- **Usage per UTC calendar month** (ADR 0007): the allowlist keeps one usage entry per investor per period and a new month starts from zero by itself. `reset_consumed` and the monthly reset are gone; the monthly job is the cap rewrite only, and the backend drops its skip-open-positions rule. `consume` returns the period it charged; `restore` takes `(period, amount)` pairs and fails only when a month cannot account for the amount. The known issue of refunds after the reset is resolved ([5.2](#52-allowlist), [5.6](#56-after-failure), [11](#11-open-points)).
- **OpenZeppelin roles on the allowlist** (ADR 0008): the platform multisig is the access-control admin and the only upgrader; Base's single controller map becomes `allocator` (the hot key: allocations, and the role-admin of `sale`) and `sale` (each sale contract: consume and restore only), closing Base audit NF-01; only the admin grants `allocator`; `renounce_admin` always fails (6105); the containment runbook for a leaked hot key. Codes 2000 and 2007 surface unchanged ([1](#1-parties-roles-and-keys), [R6](#r6-error-codes)).
- **No cap cron:** caps are written at KYC approval and when compliance changes them, as on Base; the monthly cap rewrite that 0.6 described is gone ([5.2](#52-allowlist)). L4's planned 6219 `NotController` becomes `NotSale`.
- **Allowlist additions:** getters `allocation` (a view with the current period and its usage), `usage(investor, period)`, `remaining`, `can_invest`, `current_period`, `schema_version` and the role enumeration; codes 6102 `InvalidAmount` (was `NegativeAmount`), 6103 `RestoreExceedsUsage` (was `RestoreExceedsConsumed`), 6105 `RenounceBlocked`, 6106 `InvalidPeriod`; `allocation_consumed` and `allocation_restored` carry `period`; an `initialized` event; the caller is the last argument of every write.
- **Refund batch invalidated:** `allocation_restored` measures 268 B and a refund emits one per month the investor bought in; L4 re-measures and sets the limit ([6.4](#64-batch-sizes), [R5](#r5-event-sizes)).
- **Expiry:** usage entries; the caller's role entry kept to the maximum by every write and the granted entry by every grant; OpenZeppelin's role getters extend what they read; old months left to expire; the archive note for late refunds ([9](#9-storage-and-expiry)).
- **Batch limits are bound by write entries**, not events: 31 of 50 at 30 allowlist entries ([6.4](#64-batch-sizes), [R5](#r5-event-sizes)).
- **Handed to L4:** the reservation keeps the amount paid per period; `refund` and `cooling_off_refund` restore per month ([offer-sale.md](offer-sale.md)).

**0.6, 2026-10-09.** `offer-token` delivered (L2). Its document now describes the deployed contract. Changes here:

- **No access control on the token** (ADR 0005): `admin`, `xfer_admin`, `pauser` and `upgrader` are all stored addresses fixed at construction. The role calls and events, codes 2000 and 2007, and 6002 `RenounceBlocked` no longer apply to the token. The allowlist and the sale contract are unchanged here.
- **Every privileged token call takes its caller** as the last argument (`set_transfer_whitelist`, `set_offer_uri`, `admin_transfer`, as `pause`, `unpause` and `upgrade` already did), so a signed but wrong caller fails with the power's own code instead of only an authorization error.
- **Inventory decided** (ADR 0006): the supply mints to the sale contract's precomputed address. Salts are derived from the offering identifier; the script, its re-run rule and the manifest layout are in [5.1](#51-deploying-an-offering).
- **Token additions:** an `initialized` event at construction; codes 6002–6008 (`BurnDisabled`, one per power, `InvalidSupply`, `UriTooLong`); `burn` and `burn_from` exist and always fail, so the token has the full SEP-41 interface; a zero or negative supply is rejected.
- **Expiry:** the token tops its instance and the entries a call touches up to the network maximum (about 180 days) once they fall a month below it, instead of OpenZeppelin's 30 days. Balances only OpenZeppelin touches keep its rule.
- **Limits:** the offering URI holds at most 256 bytes (6008). `upgrader` is documented as the trust root.

**0.5, 2026-10-06.** Changes from three reviews (against the team decisions, against Base's code, against Soroban):

- **Roles:** the offering's owner and admin is the **tokenizer**'s treasury, as on Base (`tokenizerOrgId`, the Safe that owns every offering contract). "Issuer" now means only the SPE that receives a payout share. Renamed in text and diagrams; no identifier changed.
- **Downgraded to recommendations pending the team meeting**, each with its question in [11](#11-open-points): cooling-off enforced on chain (ADR 0002), withdraw only released money (ADR 0004), the platform's pause power (ADR 0003), the BRL → USDC conversion (with who sets the price and whether the limit is shared across chains), the scope of a paused sale contract (recommendation (c)), and leftover tokens (now a product and legal question; `admin_transfer` can move them, so they are not locked, and can also break `release`).
- **Base facts corrected:** the deployment batch has 11 calls and deploys a TokenDistributor (out of T1 scope); the tokenizer's officers approve deployment in-app and the platform wallet holds the supply at mint; SCAN-01's recommended fix was `onlyOwner`, ours is different; Base has three approval windows (5 min, 30 min, 2 h); the platform could already stop purchases on Base through the allowlist; the Base app requires every signer for finalize and distribution; the investor pays gas in BRLA on Base; the audit response's NF-04 backend check doesn't exist; `withdrawOfferTokens` is also never called; the restore-after-reset bug is reachable by a direct call; the payout must be computed from `withdrawable`; Base's ledger has no intent kinds for release or refund; Base's registry has no USDC currency at all.
- **Stellar facts corrected:** CAP-85 gives Soroban a beacon equivalent since protocol 28 (T1 on sdk 26 upgrades per contract; L8 open point); the refund batch measures 792 B per investor, 15.8 KB at 20, about 3% margin (limit kept at 20, reviewed in L4); the allowlist batch is about 7.4 KB; the token is SEP-41 except `burn` / `burn_from`; `upgraded` carries `from_schema_version`, emitted by the old code; failure results include `RESOURCE_LIMIT_EXCEEDED` and `INSUFFICIENT_REFUNDABLE_FEE`, wrapped in `txFEE_BUMP_INNER_FAILED` under (A); multisig thresholds default to 0 and must be set; the authorization entry is frozen before signatures are collected; USDC is `AUTH_REVOCABLE` and the sale contract's balance can be frozen; `Error(Auth, …)` happens at `require_auth`; the nonce entry lives until the expiry ledger; the exact contract-ID preimage; the footprint for the demo's failing transactions; R7 split into network settings, protocol constants and RPC defaults.
- **Internal consistency:** `activate` also requires the `controller` role (NF-06); USDC (SAC) error codes 8, 10, 11, 13 listed; the 30-payout limit derived in [R5](#r5-event-sizes); `pause_changed` is the pause evidence; 6207 / 6208 aligned between [7.3](#73-rejections-as-evidence) and [8.1](#81-the-grants-terms); `role_admin_changed` added to [R4](#r4-inherited-event-shapes); `withdraw_tokens` goes to the address the owner names; the T1 deployer key is the hot key on testnet only; the L5 indexer replaces RPC reads in T2; the backend stores the `getTransaction` response at confirmation because RPC retention is about 7 days; "the sale" reads "the sale contract".

**0.4, 2026-10-06.** Restructured for readability; no decision changed.

**0.3, 2026-10-06.** Changes from a walkthrough of every item with Leo:

- The Base × Stellar roles diagram was added to [1](#1-parties-roles-and-keys).
- Items 3 (BRL → USDC cap), 5 and 11 (cooling-off enforcement and withdrawals), 23 (leftover tokens) and 25 (pause scope) were sent to the team; 0.5 reflects that.
- Pattern (B) is recommended; pattern (A) stays documented.
- Lazy reset per investor added as an L3 candidate for the monthly reset and the restore issue.
- Batch sizes are marked for review in L4, with the backend's rolling-release job as team work.
- In Tranche 1, offerings are deployed by the repository's script and the backend only registers addresses. From Tranche 2 the backend deploys through the L8 factory.

**0.2, 2026-10-02.** Changes after a review against Base's contracts:

- **Roles and pause:**
  - the offering owner's roles (called "issuer roles" until 0.4, now the tokenizer's) are stored addresses, and the platform holds the access-control admin;
  - `pause` and `unpause` take a caller and emit `pause_changed`;
  - controllers can revoke as well as grant.
- **Withdrawals:** only released money can be withdrawn (NF-04).
- **Known issues:** restoring allowlist room after the monthly reset fails, as in Base; carried as a known issue.
- **Token:** the initial holder is whitelisted automatically, and snapshot is removed.
- **Sale:**
  - fee-on-transfer credits what arrives;
  - finalize checks that the sold tokens are still held;
  - the supply is read from the token;
  - `purchased` and `refunded` carry the offering's totals;
  - a new `configured` event;
  - more read functions.
- **Allowlist:** `remaining` never goes negative, and a cap of 0 is valid.
- **Events:** batch sizes re-estimated.

**0.1, 2026-10-02.** First draft.
