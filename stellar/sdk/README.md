# @bwb-labs/sdk

BWB's Stellar transaction layer. It provisions users' embedded wallets through Privy, opens their accounts and trustlines on reserves the platform sponsors, builds every envelope from a platform channel account, collects the signatures it needs, and submits it under a fee-bump the platform pays. On top of that it creates organizations' multisig treasuries, changes their signers, and creates tokenized offerings.

Balance and payment reads are not part of this release.

## Modules

| Module | Exports | What it does |
|---|---|---|
| [`network`](src/stellar/network.ts) | `connect`, `NETWORK`, `passphraseOf`, `networkIdOf`, `usdcOf`, `accountKey` | An RPC connection that tries each endpoint in order and refuses one that serves another network. |
| [`signing`](src/stellar/signing.ts) | `HashSigner`, `privySigner`, `keypairSigner`, `isSignatureOf` | A signer is an address and a function that signs a hash. `privySigner` signs through Privy's raw signing, so no key ever leaves Privy. `isSignatureOf` checks a signature made in the browser before it is used. |
| [`wallet`](src/stellar/wallet.ts) | `ensureStellarWallet`, `walletOpeningOperations` | Reuses the user's Privy embedded Stellar wallet or pregenerates one, and builds the sponsored account creation and USDC trustline. |
| [`relay`](src/stellar/relay.ts) | `createRelay`, `RELAY_FAILURE` | `submitAsPlatform` for envelopes only platform keys sign; `prepareForSigners` and `submitSigned` for envelopes users or officers sign. Every envelope is sourced from a channel and fee-bumped by the sponsor. |
| [`treasury`](src/stellar/treasury.ts) | `treasuryCreationOperations`, `signerChangeOperations`, `readSignerSet` | An organization's treasury is a native multisig: its officers are its signers, at one threshold, with the master key disabled. |
| [`offering`](src/stellar/offering.ts) | `offerAddresses`, `offerCreation`, `holdingsDistributorCreation` | The calls that create an offering through the contract factories, and the addresses they give its contracts. See [Creating an offering](#creating-an-offering). |
| [`holdings-distributor`](src/holdings-distributor.ts) | `client.holdingsDistributor({ address })`, `DISTRIBUTOR_REFUSAL`, `UNCLAIMABLE_REASON` | Takes the money the issuer pays back and plans the claims that pay each holder. See [Paying the holders back](#paying-the-holders-back). |
| [`yield`](src/yield.ts) | `client.yield({ vault })`, `accruedYield`, `annualYield`, `YIELD_REFUSAL` | Deposits into and withdraws all from a yield vault with one signature each, and reads position, share price and rate. See [Earning yield](#earning-yield). |
| [`soroban`](src/stellar/soroban.ts) | `invokeContractOperation`, `prepareSorobanTransaction`, `simulateRead`, `contractExists`, `scv` | Contract calls: simulation, resource assembly and read-only views. |

Every function that can fail for an expected reason returns a `Result`: `{ success: true, data }` or `{ success: false, error: { code } }`. The relay's codes are:

| Code | Meaning |
|---|---|
| `preparationFailed` | The envelope could not be built |
| `simulationReverted` | A contract call failed its simulation |
| `signingFailed` | A signer did not sign, or a signature is not of the envelope; nothing was sent |
| `relayAccountMissing` | The channel or source account does not exist on chain |
| `submissionFailed` | The envelope was sent and may still land; `transactionHash` names it |
| `timeBoundPassed` | The envelope can no longer land |
| `transactionFailed` | The network applied and refused it; `providerMessage` holds the result code |

## Creating an offering

Two calls to the [contract factories](../docs/offer-factory.md) create an offering's contracts, both signed by a deployer of the factories. `offerCreation` creates the token and the sale, with the sale active; if any part fails nothing is created. `holdingsDistributorCreation` creates the contract that later [pays the holders back](#paying-the-holders-back).

```ts
const { token, sale } = offerAddresses({ network, offerFactory, offeringId })
const offer = offerCreation({
  offerFactory, offeringId, deployer, treasury,
  tokenName, tokenSymbol, offeringURI, totalTokens,
  pricePerQuota, // in the payment asset's smallest unit
  coolingOffSeconds,
  minSuccessPercent: 75, // of the supply, from 10 to 100
})
const distributor = holdingsDistributorCreation({
  network, holdingsDistributorFactory, offeringId,
  deployer, owner: issuerTreasury, token,
})
// Relay offer, then distributor.operation, each signed by the deployer.
```

The factory and the offering's id alone fix the addresses, so they are known before the contracts exist and a call sent twice creates nothing new. A contract found at one of them is not proof of who created it with what: read its owner and its contracts before trusting it.

The calls do not carry the payment asset, the allowlist, the code or the platform's address. Each factory stores the ones it needs, and its owner can change them: read `config()` on the factory before a call that depends on them.

Two offerings created at once can collide on the allowlist: the network refuses the second, which creates nothing and can be sent again ([Two creations at once](../docs/offer-factory.md#two-creations-at-once)).

## Buying quotas

One sale interface serves every chain. The configuration holds a client for each chain id a deployment serves, and the SDK returns the strategy for the offering's chain id, bound to that offering. Each chain is named by its own identifier: a Stellar chain by its network id, the SHA-256 of its passphrase, and a Base chain by its EVM chain id. The client must serve that chain, or every call returns `chainMismatch`. The caller builds the client and owns any fallback across endpoints; `connect` is one way to build it.

| Constant | Chain id | Strategy |
|---|---|---|
| `CHAIN_ID.STELLAR_TESTNET` | `cee0302d…ecd472`, the testnet network id | Stellar |
| `CHAIN_ID.STELLAR_MAINNET` | `7ac33997…45a979`, the mainnet network id | Stellar |
| `CHAIN_ID.BASE_TESTNET` | `84532` | None yet, refused with `chainNotSupported` |
| `CHAIN_ID.BASE_MAINNET` | `8453` | None yet, refused with `chainNotSupported` |

```ts
import { CHAIN_ID, connect, createBwbSdk, NETWORK } from '@bwb-labs/sdk'

const rpc = connect({ network: NETWORK.TESTNET, rpcUrls: ['https://soroban-testnet.stellar.org'] })
const bwb = createBwbSdk({ chains: { [CHAIN_ID.STELLAR_TESTNET]: { rpc } } })

const client = bwb.select(CHAIN_ID.STELLAR_TESTNET)
if (!client.success) return client
const sale = client.data.sale({ address: saleAddress })

const prepared = await sale.buy({ buyer, amount })
if (!prepared.success) return prepared
// The buyer signs prepared.data.entryHash with their wallet.
const authorized = await sale.authorize({ prepared: prepared.data, signature })
if (!authorized.success) return authorized
// Relay authorized.data.invocation, then read the purchase from the settled transaction.
const receipt = sale.purchaseReceipt({ buyer, transaction: { chainId: CHAIN_ID.STELLAR_TESTNET, resultMeta } })
```

`select` returns a client bound to one chain, so its `sale` takes only the offering's address. `bwb.sale({ chainId, address })` does both steps at once and returns the same refusals as `select`.

`buy` returns one authorization entry covering the purchase and its USDC transfer. `authorize` checks the signature against that entry and simulates the signed call again, so the relay assembles resources that cover signature verification. The source of the relayed transaction must not be the buyer.

A treasury buys through the same two calls. Naming a `treasury` and a `validUntil` in place of a `buyer` prepares one entry for its officers to co-sign, as for a [close](#closing-a-sale), and `authorize` takes their `signatures` in place of one `signature`.

```ts
const buying = await sale.buy({ treasury, amount, validUntil: approvalDeadline })
if (!buying.success) return buying
// Each officer signs buying.data.entryHash, within buying.data.expirationLedger.
const authorized = await sale.authorize({ prepared: buying.data, signatures })
if (!authorized.success) return authorized
// Relay authorized.data.invocation, then read the purchase with purchaseReceipt({ buyer: treasury, transaction }).
```

The entry covers what an investor's does, the purchase and its USDC transfer, with the treasury as the buyer. It lives until `validUntil`, converted and checked as for a close. `authorize` refuses, without asking the chain, a prepared purchase whose treasury, amount or entry no longer agree with each other, then checks the signatures as for a close. A prepared purchase stored while the officers sign must come back with its `amount` as a `bigint`. Preparing reserves nothing: the signed purchase is simulated again, and refused if the quotas, the allocation or the balance ran out in the meantime.

| Refusal | Meaning |
|---|---|
| `chainNotConfigured` | The configuration holds no client for the offering's chain id |
| `chainNotSupported` | The SDK has no strategy for that chain id yet |
| `chainMismatch` | The configured client reports another network id than its chain id |
| `chainUnavailable` | No endpoint answered |
| `invalidBuyer` | The buyer is not an account address |
| `invalidTreasury` | The treasury is not an account address, holds no account on chain, or does not own the sale whose raise it pays out |
| `unexpectedResponse` | The address did not answer like a sale |
| `unreadableTransaction` | The settled transaction is malformed or in a format this version cannot read |
| `investorNotEnabled` | The investor is not on the allowlist |
| `allocationExceeded` | The purchase exceeds the investor's allocation this period |
| `tooManyReceipts` | The investor holds the most live receipts this sale allows |
| `saleNotActive` | The sale is not open for buying, so it cannot be closed either |
| `belowMinimum` | The sale has not sold its minimum, so it cannot close; fail it with `cancel` instead |
| `notWholeQuotas` | The amount is not an exact multiple of the price |
| `exceedsSupply` | Fewer quotas are left than the amount buys |
| `tooManyPurchases` | The investor holds the most live purchases this offering allows |
| `insufficientBalance` | The buyer holds too little of the payment asset |
| `balanceFrozen` | The asset's issuer froze the balance |
| `trustlineMissing` | The buyer has no trustline for the payment asset |
| `entryExpired` | The signed entry reached its expiration ledger; prepare the call again |
| `validUntilPassed` | The `validUntil` of a treasury's call has already passed on chain |
| `validUntilTooLate` | The `validUntil` of a treasury's call is later than the network lets an entry live |
| `signatureMismatch` | A signature is not over this entry as prepared, or not by the buyer or a signer of the treasury |
| `belowThreshold` | Fewer officers signed than the treasury's threshold |
| `unexpectedAuthorization` | The simulation asked for something other than one entry covering the call, or a prepared call no longer holds it |
| `purchaseNotFound` | The settled transaction holds no purchase by this buyer in this sale |
| `coolingOffClosed` | No investment of the buyer is still inside its cooling-off window |
| `nothingReserved` | The buyer holds no investment in this sale |
| `saleDecided` | The sale is decided, Successful or Failed, or not yet activated, so it cannot be failed and no investment can be undone, by the buyer or by the tokenizer; a failed sale refunds everyone through [its own refund](#failed-sales) |
| `saleNotFailed` | The sale has not failed, so its buyers cannot be refunded all at once |
| `refundNotFound` | The settled transaction holds no refund of the kind asked for, cooling-off or tokenizer, to this buyer in this sale |
| `invalidReceipts` | A tokenizer refund must name 1 to 20 receipt numbers, each once |
| `unknownReceipt` | The buyer holds no investment under one of the receipts named, so nothing was refunded |
| `saleNotClosing` | The sale is not waiting to be finished: it is still active, or already finished or failed |
| `coolingOffOpen` | A cooling-off window is still open, so the sale cannot be finished yet; the message names when it can |
| `quotasMissing` | Quotas the sale sold have been moved out of its balance |
| `paused` | The sale or its offering token is paused |
| `finalizeNotFound` | The settled transaction holds no finish of this sale |
| `saleNotSuccessful` | The sale is not finished, so its quotas cannot be delivered nor its raise paid out |
| `saleNotWhitelisted` | The offering token no longer lets the sale send quotas: its admin removed the sale from the token's whitelist |
| `tooManyPayees` | A payout names more than 30 legs |
| `invalidPayouts` | A payout names no leg, a payee that is not an account address, or an amount that is not positive |
| `exceedsWithdrawable` | A payout totals more than the sale raised less what it already paid out |
| `unpayablePayees` | Some payee cannot receive the payment asset; the refusal lists each in `unpayable`, with the reason |
| `payoutNotFound` | The settled transaction pays no leg of this sale's payout |
| `contractRefused` | The contract refused for another reason; the message carries its error |

## Closing a sale

The treasury that owns a sale closes it, and its officers co-sign one authorization entry. A sale that sells out closes during its last purchase, with no entry to sign.

```ts
const closing = await sale.close({ treasury, validUntil: proposalDeadline + 5 * 60_000 })
if (!closing.success) return closing
// Each officer signs closing.data.entryHash, within closing.data.expirationLedger.
const authorized = await sale.authorizeClose({ prepared: closing.data, signatures })
if (!authorized.success) return authorized
// Relay authorized.data.invocation.
```

`close` simulates the close and returns the one entry the treasury signs. `validUntil` is the moment, in Unix milliseconds, until which the signed entry must stay valid: the platform passes its proposal deadline plus five minutes, so officers who sign at the end of the window still have time for the close to land. The SDK turns it into an expiration ledger from the latest ledger's close time and the network's target ledger time, rounding up to the next ledger. Ledgers that close faster than the target spend the entry early, which the five minutes absorb. The entry of an investor's purchase keeps its fixed 360 ledgers, about thirty minutes. A moment the chain has already reached, or reaches while the close is prepared, is refused as `validUntilPassed`, and one past the longest lifetime the network allows an entry (`max_entry_ttl`, about 180 days on testnet) as `validUntilTooLate`. `authorizeClose` takes one `{ address, signature }` per officer, each a `0x`-prefixed hex ed25519 signature over the entry hash. Without asking the chain, it refuses an entry that is not this treasury's close of this sale, and a signature that is not over the entry as prepared, expiration ledger included. It then reads the treasury's signers and refuses a signature by anyone else, or fewer distinct officers than the treasury's threshold, before anything is simulated. Last, it puts every signature on the entry in raw public key order and simulates the signed close again.

`read()` reports `finalizableAt` from the sale's first purchase on: the time, in Unix milliseconds, from which the sale can be finalized and its distribution begin. The contract counts it from the latest purchase and keeps it after `finalize`, so a Successful sale still reports its distribution date. While the sale is Active the time moves with each purchase, and a Failed sale distributes nothing. Before any purchase the field is absent. It also reports `releasedQuotas`, the quotas already delivered to their buyers, and `withdrawable`, what the sale can still pay out: what it raised less what it paid out, once the sale is Successful, and zero before.

## Cooling-off refunds

A buyer may undo their investments while each one's cooling-off window is open. `investments` lists what the buyer holds; an investor and a treasury refund through `coolingOffRefund` and `authorizeRefund`, each naming what they name in `buy` and `authorize`, without the amount; `refundReceipt` reads what came back, for either.

```ts
const held = await sale.investments({ buyer })
if (!held.success) return held
// Each investment: { receipt, quotas, paid, purchasedAt, refundableUntil }, times in Unix milliseconds.

const prepared = await sale.coolingOffRefund({ buyer })
if (!prepared.success) return prepared
// The buyer signs prepared.data.entryHash with their wallet.
const authorized = await sale.authorizeRefund({ prepared: prepared.data, signature })
if (!authorized.success) return authorized
// Relay authorized.data.invocation, then read the refund from the settled transaction.
const refund = sale.refundReceipt({ buyer, transaction: { chainId: CHAIN_ID.STELLAR_TESTNET, resultMeta } })
```

```ts
const refunding = await sale.coolingOffRefund({ treasury, validUntil: approvalDeadline })
if (!refunding.success) return refunding
// Each officer signs refunding.data.entryHash, within refunding.data.expirationLedger.
const authorized = await sale.authorizeRefund({ prepared: refunding.data, signatures })
if (!authorized.success) return authorized
// Relay authorized.data.invocation, then read the refund with refundReceipt({ buyer: treasury, transaction }).
```

`investments` takes any account, a treasury's included. An investment is refundable while the ledger time is at or before its `refundableUntil`. A buyer with nothing reserved has no investments.

The refund returns every investment still inside its window when the transaction lands, so a prepared refund names no amount. An investment whose window closes in between stays, and `refundReceipt` reports the quotas and amount actually returned, and in `receipts` the investments undone (empty for a sale deployed before its refund event carried them). If the allowlist refused to restore the buyer's allocation, the money still comes back and `chargedReceipts` names the receipts whose allocation stays consumed; otherwise it is empty.

The entry covers `cooling_off_refund(buyer)` alone: the payment back and the allowlist restore are the sale's own calls. An investor's entry lives 360 ledgers, as their purchase's does. A treasury's lives until `validUntil`, converted and checked as for a close, and its signatures are checked against the treasury's signers and threshold before the signed refund is simulated. The SDK does not bound `validUntil` by the windows: an approval that outlives the earliest window still refunds the investments inside theirs.

## Tokenizer refunds

The treasury that owns a sale may undo chosen investments of one buyer, without the buyer's signature and whether or not their cooling-off windows are still open, while the sale is Active or Closing. Its officers co-sign one authorization entry, as for a close.

```ts
const held = await sale.investments({ buyer })
if (!held.success) return held
const receipts = held.data.filter(chosen).map(({ receipt }) => receipt)

const refunding = await sale.tokenizerRefund({ treasury, buyer, receipts, validUntil: approvalDeadline })
if (!refunding.success) return refunding
// Each officer signs refunding.data.entryHash, within refunding.data.expirationLedger.
const authorized = await sale.authorizeTokenizerRefund({ prepared: refunding.data, signatures })
if (!authorized.success) return authorized
// Relay authorized.data.invocation, then read the refund from the settled transaction.
const refund = sale.tokenizerRefundReceipt({ buyer, transaction: { chainId: CHAIN_ID.STELLAR_TESTNET, resultMeta } })
```

`receipts` names 1 to 20 investments by the receipt numbers `investments` lists, each once; anything else is refused as `invalidReceipts` before the chain is asked. Each investment named is undone whole: its payment goes back to the buyer, its quotas go back on sale. The refund is all or nothing. If the buyer no longer holds one of the receipts, for instance because they refunded it themselves in the meantime, preparing or authorizing the refund is refused as `unknownReceipt`, or as `nothingReserved` when they hold nothing any more, and the treasury prepares another. A refund already authorized when that happens fails on chain, and `tokenizerRefundReceipt` finds no refund in it.

The entry covers `refund_purchases(buyer, receipts, treasury)` alone, with the receipts in the order given. `authorizeTokenizerRefund` refuses, without asking the chain, a prepared refund whose buyer, receipts or entry no longer agree with each other, then checks the signatures and `validUntil` as for a close. Only the sale's owner may refund: for any other treasury, preparing the refund is refused as `contractRefused`, so there is nothing to sign.

`tokenizerRefundReceipt` reports the quotas and amount returned, the `receipts` undone and, as for a cooling-off refund, the `chargedReceipts` whose allocation the allowlist refused to restore. A tokenizer refund that leaves a Closing sale below its minimum puts it back to Active, which `read()` shows.

## Failed sales

The treasury that owns a sale may declare it failed while it is Active or Closing, whether or not it reached its minimum. Its officers co-sign one authorization entry, as for a close. From then on nobody can buy, and every buyer can be refunded.

```ts
const cancelling = await sale.cancel({ treasury, validUntil: approvalDeadline })
if (!cancelling.success) return cancelling
// Each officer signs cancelling.data.entryHash, within cancelling.data.expirationLedger.
const authorized = await sale.authorizeCancel({ prepared: cancelling.data, signatures })
if (!authorized.success) return authorized
// Relay authorized.data.invocation; read() then reports the sale as failed.
```

The entry covers `cancel(treasury)` alone, and its signatures and `validUntil` are checked as for a close. A sale that is already failed or finalized is refused as `saleDecided`. Only the sale's owner may fail it: for any other treasury, preparing the cancellation is refused as `contractRefused`.

Once the sale has failed, `failedSaleRefund` prepares the refund of every buyer named. Nobody signs it: the sale pays each buyer itself, and anyone may relay the calls.

```ts
const refund = await sale.failedSaleRefund({ buyers })
if (!refund.success) return refund
for (const { buyers, invocation } of refund.data.batches) {
  // Relay invocation, then read who was paid from the settled transaction.
  const receipts = sale.refundReceipt({ buyers, transaction: { chainId: CHAIN_ID.STELLAR_TESTNET, resultMeta } })
}
for (const { buyer, reason } of refund.data.unpayable) {
  // Nothing was prepared for this buyer; call again once the reason is gone.
}
```

One call to the contract refunds at most 16 buyers and 48 event units, 2 for each buyer and 1 for each investment they hold, so the buyers come back in `batches`, each simulated. Before the sale fails, the refund is refused as `saleNotFailed`.

Call it again with the same buyers at any moment, for instance after a batch did not land. It reads from the chain what each buyer still holds, so those already refunded drop out. A batch relayed twice pays nobody twice.

One buyer who cannot receive the payment asset fails their whole batch, so such buyers come back in `unpayable` instead. The SDK reads each buyer's trustline and applies the checks the asset's contract makes on a payment:

| Reason | The buyer's trustline |
|---|---|
| `trustlineMissing` | Does not exist |
| `balanceFrozen` | Lacks the issuer's full authorization (`AUTHORIZED_FLAG`), which includes one left only with `AUTHORIZED_TO_MAINTAIN_LIABILITIES_FLAG` |
| `trustlineLimitExceeded` | Has no room for the refund under its limit, counting what its open offers may still buy |

A freeze of the sale's own balance is no buyer's fault: it refuses the whole refund as `balanceFrozen`. A sale paid in a token that is not an issued Stellar asset is refused as `unexpectedResponse`.

`refundReceipt` with the `buyers` of a batch in place of one `buyer` answers one row for each buyer that transaction refunded: what it answers for a [cooling-off refund](#cooling-off-refunds), and the `buyer`. A failed sale's refund is read with `buyers` even for one buyer: with `buyer`, only a cooling-off refund is found. A batch whose buyers had all been refunded already pays nobody and reads as an empty list, not as `refundNotFound`.

## Distributing a sale

A closed sale is finished once every cooling-off window has run out: from then on no investment can be undone, its unsold quotas are burned, its quotas can be delivered and its raise paid out.

```ts
const finishing = await sale.finalize()
if (!finishing.success) return finishing
// Relay finishing.data.invocation, then read what it burned from the settled transaction.
const finished = sale.finalizeReceipt({ transaction: { chainId: CHAIN_ID.STELLAR_TESTNET, resultMeta } })
```

Nobody signs `finalize`: anyone may relay it, and the SDK simulates it before returning it. Before `read().finalizableAt` it is refused as `coolingOffOpen`, with that time in the message; a sale that is not closing, still active or already finished or failed, as `saleNotClosing`. It is also refused as `quotasMissing` when quotas the sale sold have been moved out of its balance, and as `paused` while the offering token is paused, since the burn cannot run; both are the tokenizer's to undo, or it fails the sale with `cancel`. `finalizeReceipt` reports the quotas `burned`, and refuses a transaction with no finish of this sale as `finalizeNotFound`.

Once the sale is finished, `release` prepares the delivery of every buyer's quotas. Nobody signs it either.

```ts
const release = await sale.release({ buyers })
if (!release.success) return release
for (const { buyers, invocation } of release.data) {
  // Relay invocation, then read who received what from the settled transaction.
  const delivered = sale.releaseReceipt({ transaction: { chainId: CHAIN_ID.STELLAR_TESTNET, resultMeta } })
}
```

One call to the contract delivers to at most 30 buyers, so the buyers come back in batches, each simulated. It reads from the chain who still holds quotas, so a buyer named twice is served once, and those already delivered to drop out: call it again with the same buyers after a batch did not land. A batch relayed twice delivers nothing twice. Before the sale is finished, the release is refused as `saleNotSuccessful`.

No single buyer can fail a batch: the offering token keeps no trustlines and takes any account the sale sends to. A release fails whole, and is refused as such: `paused` while the sale or the offering token is paused, `saleNotWhitelisted` when the token's admin removed the sale from the token's whitelist, and `quotasMissing` when quotas were moved out of the sale's balance after it was finished.

`releaseReceipt` answers one row for each buyer the transaction delivered to: the `buyer`, the `quotas` delivered and what they `paid` for them.

The treasury that owns the sale pays out its raise in one payout, whose officers co-sign one authorization entry with the payees and amounts fixed. They may sign it before the sale is finished, once its last cooling-off window is over, so that one approval covers the finish, the releases and the payout.

```ts
const paying = await sale.payout({ treasury, legs: [{ payee, amount }], validUntil: approvalDeadline })
if (!paying.success) return paying
// Each officer signs paying.data.entryHash, within paying.data.expirationLedger.
// Relay the finish first: before it lands, authorizePayout is refused as saleNotSuccessful.
const authorized = await sale.authorizePayout({ prepared: paying.data, signatures })
if (!authorized.success) return authorized
// Relay authorized.data.invocation, then read each leg paid from the settled transaction.
const paid = sale.payoutReceipt({ transaction: { chainId: CHAIN_ID.STELLAR_TESTNET, resultMeta } })
```

The entry covers `withdraw_payment(legs, treasury)` alone, with the legs in the order given: the sale pays each leg from its own balance. Since the contract refuses that call until the sale is finished, the SDK builds the entry itself rather than from a simulation, and checks before anything is signed:

| Refusal | When |
|---|---|
| `tooManyPayees` | More than 30 legs, the most one call pays |
| `invalidPayouts` | No leg, a payee that is not an account address (which also keeps the sale from paying itself), or an amount that is not positive |
| `invalidTreasury` | The treasury does not own the sale |
| `coolingOffOpen` | The sale is closed and a cooling-off window is still open; the message names when it closes |
| `saleNotSuccessful` | The sale is neither closed nor finished |
| `exceedsWithdrawable` | The legs total more than the sale raised less what it already paid out |
| `unpayablePayees` | Some payee cannot receive the payment asset; the refusal's `unpayable` lists each one, with the reason the [failed sale's refund](#failed-sales) gives for a buyer |

While the sale is closed, `read().withdrawable` is still zero, so the legs are sized from `raised`. A payee named in two legs is paid twice, and the room under their trustline is checked for both together. The entry lives until `validUntil`, converted and checked as for a close. `authorizePayout` refuses, without asking the chain, a prepared payout whose treasury, legs or entry no longer agree with each other, so its amounts must come back as `bigint`. It then checks the signatures and the threshold as for a close, and last simulates the signed payout, which passes only once the sale is finished: before that it is refused as `saleNotSuccessful`, and the same prepared payout and signatures authorize it after the finish lands. A payee that dropped their trustline in the meantime fails the simulation as `trustlineMissing`.

`payoutReceipt` answers one row for each leg the transaction paid, in order: the `payee` and the `amount`. A transaction that paid no leg of this sale is refused as `payoutNotFound`, since every payout pays at least one.

## Paying the holders back

An offering's [holdings distributor](../docs/offer-holdings-distributor.md) pays its returns to whoever holds its quotas. Its owner, the issuer's treasury, deposits the money with one entry its officers co-sign. Each holder's part, which follows their quotas and is rounded down, then leaves in claims nobody signs.

The distributor is created with its offering: see [Creating an offering](#creating-an-offering).

```ts
const distributor = client.data.holdingsDistributor({ address })

const depositing = await distributor.deposit({ treasury: issuerTreasury, amount, validUntil: approvalDeadline })
if (!depositing.success) return depositing
// Each officer signs depositing.data.entryHash, within depositing.data.expirationLedger.
const authorized = await distributor.authorizeDeposit({ prepared: depositing.data, signatures })
if (!authorized.success) return authorized
// Relay authorized.data.invocation. Once it lands, plan the claims.

const claim = await distributor.claim({ holders })
if (!claim.success) return claim
for (const { holders, invocation } of claim.data.batches) {
  // Relay invocation. The payment asset's transfers from the distributor say who was paid how much.
}
for (const { holder, reason } of claim.data.unclaimable) {
  // Nothing was prepared for this holder; call again once the reason is gone.
}
```

`deposit` simulates the deposit, so whatever would refuse it is known before anybody signs. The entry covers `deposit(amount, treasury)` and, under it, the one transfer of that amount from the treasury to the distributor in the asset the distributor pays in; any other entry is refused as `unexpectedAuthorization`. It lives until `validUntil`, converted and checked as for a [close](#closing-a-sale). `authorizeDeposit` refuses, without asking the chain, a prepared deposit whose treasury, amount, payment asset or entry no longer agree with each other, so its `amount` must come back as a `bigint`. It then checks the signatures and the threshold as for a close, and simulates the signed deposit. When a deposit already landed and its answer was lost, authorizing it again is refused as `entryUsed`: look for its transaction instead of preparing another. Past its expiration ledger the refusal is `entryExpired` whether or not it landed, so look for the transaction then too.

`claim` takes every holder at once and reads from the chain what each can receive. It answers three lists, with each holder in one of them:

- `batches`: claims of at most 50 holders each, simulated, for anyone to relay. A claim the network has no room for is split in half until each part fits.
- `nothingToClaim`: holders already paid, or with no quotas.
- `unclaimable`: holders a claim would pass over, each with the `reason`. Their part stays in the distributor.

| Reason | Meaning |
|---|---|
| `trustlineMissing`, `balanceFrozen`, `trustlineLimitExceeded` | The holder's trustline cannot take their part, by the checks a [failed sale's refund](#failed-sales) makes |
| `whitelisted` | The account is on the offering token's whitelist, as the sale is. A claim never pays such an account, so it is listed whether or not its quotas earned anything |
| `distributorShort` | The owner withdrew money, and what is left does not cover this holder's part |

Call `claim` again with the same holders at any moment, for instance after a batch did not land or a reason is gone: whoever was paid moves to `nothingToClaim`, and a claim relayed twice pays nobody twice. A holder whose account stops taking the asset between the plan and the claim is passed over by the contract without failing the others, and the next plan names the reason.

Refusals are the sale's chain, balance, `validUntil`, signature, `entryExpired`, `unexpectedAuthorization`, `unexpectedResponse` and `contractRefused` codes, plus:

| Refusal | Meaning |
|---|---|
| `invalidTreasury` | The treasury is not an account address, or holds no account on chain |
| `notOwner` | Another account owns the distributor |
| `invalidAmount` | The amount is not positive |
| `noSupply` | The offering has no quotas to divide the deposit among |
| `amountTooLarge` | The deposit is more than the contract can count |
| `paused` | The distributor is paused, so it takes no deposit and pays no claim |
| `entryUsed` | The signed deposit already landed |
| `invalidHolder` | A holder is not an account address |
| `claimTooLarge` | The network has no room even for one holder's claim |

A distributor that pays in a token that is not an issued Stellar asset is refused as `unexpectedResponse` when its claims are planned.

## Earning yield

The yield module puts an amount from the investor's wallet into a yield vault and takes it all back out, each time with one signature from the investor. The interface names no provider; the Stellar implementation talks to a [DeFindex](https://docs.defindex.io) vault of one asset by calling the vault contract directly. It follows the sale's steps: prepare, the owner signs the entry hash, authorize, relay.

```ts
const client = bwb.select(CHAIN_ID.STELLAR_TESTNET)
if (!client.success) return client
const vault = client.data.yield({ vault: vaultAddress })

const view = await vault.read() // asset, sharePrice, totalFunds, fees, strategies, paused, ledger, closeTime
const prepared = await vault.deposit({ owner, amount }) // the app chooses the amount
if (!prepared.success) return prepared
// The owner signs prepared.data.entryHash with their wallet.
const authorized = await vault.authorize({ prepared: prepared.data, signature })
if (!authorized.success) return authorized
// Relay authorized.data.invocation from a channel under the sponsor's fee-bump, then:
const receipt = vault.receipt({ owner, transaction: { chainId: CHAIN_ID.STELLAR_TESTNET, resultMeta } })

const position = await vault.position({ owner }) // shares and their value now
const earned = vault.accruedYield({ value: position.data.value, receipts }) // may be negative
const rate = vault.annualYield({ from: aDayOrMoreAgo, to: today }) // 0.08 is 8% a year

const out = await vault.withdraw({ owner }) // always burns every share the owner holds
```

- `deposit` asks for exactly the amount; `withdraw` has no amount and sets a minimum out 0.5% below what the withdraw pays when simulated (with no minimum) just before.
- Amounts are integers in the asset's smallest unit. Shares have 7 decimals; `sharePrice` is asset units per whole share (10^7 share units), rounded down.
- Every read carries a `ledger` and its `closeTime`: the latest ledger when the read began. Its values come from that ledger or one a few seconds newer, never older, so the stamp never makes data look fresher than it is.
- `accruedYield` is the current value minus everything deposited since the last withdraw; the app keeps the receipts. `annualYield` compounds the change between two share-price readings and refuses readings less than a day apart (`historyTooShort`) or a newer one more than 48 hours old, or with a close time or `now` that is not a finite number (`staleReading`), and a reading without a share price, from a vault with no shares (`noSharePrice`). Store the share price once a day to feed it.
- DeFindex pauses strategies, not vaults. The SDK applies no rule for a paused strategy: deposits and withdrawals go through, and `paused` is true in `read()` when any strategy is paused. A deposit made then stays idle in the vault.

Refusals are the sale's chain, signature, balance and `contractRefused` codes, plus `invalidOwner`, `invalidAmount`, `unsupportedVault` (not a vault, more than one asset, or an asset whose decimals cannot be read), `nothingToWithdraw`, `receiptNotFound`, `historyTooShort`, `staleReading` and `noSharePrice`.

### Testnet vault

[`scripts/defindex-vault.sh`](../scripts/defindex-vault.sh) creates the vault the module points at and records it as `defindex-vault` in `deployments/<network>.json`; `--help` lists its settings and `--dry-run` prints every command without sending one. Three things to know before running it:

- DeFindex's `fixed_apr` strategy is not installed on testnet. A build from `strategies/fixed_apr` in [defindex-io/stellar-contracts](https://github.com/defindex-io/stellar-contracts) is committed in `stellar/defindex/wasm/` (how it was built is in that crate's `src/lib.rs`); the script uploads it by default, or another file given as `FIXED_APR_WASM`.
- A vault's first deposit stays idle even with `invest: true`, because the vault invests new deposits in the ratio already invested, which is zero. The script's last step has the manager `rebalance` the first deposit into the strategy, so later deposits go straight in.
- The strategy credits yield only when someone calls its `harvest(from)`, which needs no authorization. The share price rises after each harvest, not continuously.

### Reconciliation export

`bun run yield-export` reads the vault's `deposit` and `withdraw` events from the RPC over a ledger range and writes a CSV that reconciles shares, underlying value, deposits, withdrawals and income (SCF D6, criterion 2):

```bash
bun run yield-export --start-ledger 1234567 --out yield-export.csv   # vault from deployments/testnet.json
bun run yield-export --start-ledger 1234567 --end-ledger 1240000 --vault C... --rpc https://...
```

Each event carries the vault's total shares and total funds just before it, so each row has the share price the event ran at and the totals before and after it. Without `--end-ledger` the vault's totals are read first and the range runs to the ledger of that read, ending with a `snapshot` row of those totals (a flow landing after the read is left out of both); the RPC serves no past state, so a closed range (`--end-ledger` included) has no snapshot. `income` is the change in total funds since the previous row that no deposit or withdraw explains: the yield harvested in between, net of fees.

The export checks that every event starts from the shares the previous one left and that the last one leaves the vault's current total supply, so shares minted minus shares burned equals the supply. It prints the summary and any break to stderr and exits 1 when the rows do not reconcile. The vault's first deposit mints 1,000 shares to the vault itself (DeFindex's minimum liquidity); the event counts them, so they reconcile. Rows hold ledger, time, transaction, account address and amounts, nothing else. `--redact` writes `holder 1`, `holder 2` and so on in place of the addresses, in order of appearance.

The RPC keeps events for about seven days. Run the export within a week of the flow and commit the CSV with the evidence.

## Bridging between chains

A conversion moves a holder's token currency between their own accounts, in one hop or several. A bridge is the hop that takes it from one chain, the source, to another, the destination. The `Bridge` interface has one strategy per chain:

| Method | What it does |
|---|---|
| `send` | Prepares what the holder signs at the source, capped at `maxFee`, and when those signatures expire (`expiresAt`, Unix milliseconds) |
| `authorizeSend` | Takes one signature per entry of `toSign`, in its order, and returns what to submit, in order |
| `attestation` | Reads, by the source transaction, the provider's proof that the value left the source |
| `requestAttestationAgain` | Asks the provider, by the source transaction, for a new proof, once `receive` has refused the one it issued as `attestationExpired` |
| `receive` | Prepares the delivery at the destination from that proof, and refuses a proof the destination no longer takes as `attestationExpired` |
| `sentReceipt` | Reads what left the source |
| `receivedReceipt` | Reads what arrived at the destination and the fee the provider kept |

The pure rules below need no chain.

`rescale(amount, decimals)` moves an amount between six and seven decimals. Adding a digit is always exact; removing one is refused as `losesPrecision` unless that digit is zero.

`reconcile({ sent, received, fee })` checks that what left the source equals what arrived plus the fee. It compares at the finer of the decimals, so no digit is dropped to make the sides agree, and refuses a mismatch as `amountsDisagree`.

`standingOf({ quoteExpiresAt, now, source })` says where a conversion stands from what the source chain, the provider, each delivery attempt and the platform report. Once the source confirmed, `source` carries:

| Field | What the platform reports |
|---|---|
| `attestation` | `pending` or `ready`, as `attestation` read it |
| `deliveries` | Every delivery attempt, in order and from every round, each with its `outcome`. One that landed, `delivered` or `alreadyDelivered`, also carries its `arrival`: `unread` until the arrival is read, then `reconciled` when what left equals what arrived plus the fee, or `unreconciled` |
| `roundStart` | How many attempts existed at the last staff retry: count those made before the retry's time, which needs no stored counter. Zero until staff retry. The attempts after it are the current round |
| `trying` | Whether the platform is still trying to deliver and to read the arrival; `false` once it stopped, for any reason |

```ts
standingOf({
  quoteExpiresAt,
  now,
  source: {
    status: SOURCE_STATUS.CONFIRMED,
    attestation: ATTESTATION_STATUS.READY,
    deliveries: [{ outcome: DELIVERY_OUTCOME.FAILED }, { outcome: DELIVERY_OUTCOME.DELIVERED, arrival: ARRIVAL_STATUS.UNREAD }],
    roundStart: 0,
    trying: true,
  },
})
```

| State | When | Left the source |
|---|---|---|
| `awaitingSignature` | Nobody signed and the quote has not expired | No |
| `expired` | Nobody signed before the quote expired | No |
| `sending` | Signed and sent, not confirmed yet | No |
| `failed` | The source refused it; the balance is untouched | No |
| `inTransit` | Confirmed at the source and still being tried: waiting on the proof, on a delivery, or on the arrival of a delivery that landed, with the attempts of the current round | Yes |
| `awaitingStaff` | The round's ten attempts failed or timed out, the platform stopped trying, or a delivery landed with amounts that do not reconcile; a person retries it, which starts a new round | Yes |
| `delivered` | A delivery landed, or was refused because an earlier one already had, and its arrival reconciles | Yes |

Once value has left the source, the only end is `delivered`, whatever the quote's expiry says. A reconciled arrival reads as `delivered` whatever else the report says, and a delivery that landed in an earlier round still counts. The standing gives no reason for `awaitingStaff`: the platform holds the facts it reported.

| Refusal | Meaning |
|---|---|
| `losesPrecision` | The amount has a digit the target decimals cannot hold |
| `amountsDisagree` | What left the source differs from what arrived plus the fee |
| `trustlineMissing` | The destination account cannot hold the token currency |
| `invalidRecipient` | The recipient or the account allowed to deliver is not the one the destination requires |
| `alreadyDelivered` | The destination already accepted this delivery |
| `destinationNotSupported` | The strategy cannot reach that chain from this one |
| `chainMismatch` | The client serves another chain than the strategy's, or the side named is on another chain |
| `chainUnavailable` | No endpoint of the chain answered |
| `providerUnavailable` | Circle did not answer, answered 5xx, or limited the rate |
| `providerRefused` | Circle refused to attest the burn again |
| `attestationNotExpired` | The burn has no attestation yet, or one that never expires, so there is nothing to ask for again |
| `attestationExpired` | The destination reached the attestation's expiration; ask for the attestation again, then deliver the new one |
| `invalidHolder` | The holder is not an account address |
| `signatureMismatch` | A signature is missing, out of order, or not the holder's over the entry |
| `unexpectedAuthorization` | The prepared send is not the allowance and the burn this strategy prepares |
| `entryExpired` | The chain reached the entries' expiration ledger; prepare the send again |
| `contractRefused` | The contract refused for another reason; the message carries its error |
| `unexpectedResponse` | The chain or Circle answered in a shape this version cannot read |
| `transactionNotFound` | The chain does not hold the transaction, or no longer does |
| `transactionFailed` | The transaction failed on chain |
| `transferNotFound` | The transaction moved no USDC the way a burn or a delivery does |

### From and into Stellar

From Stellar the holder signs two entries in one step, an allowance and the burn, because the burn's authorization does not cover the debit. `send` returns them in that order: the USDC allowance for Circle's TokenMessengerMinter, for exactly the amount and live until the entries' expiration ledger, and `deposit_for_burn` into Base. The entries expire 360 ledgers after the latest, about thirty minutes, and `expiresAt` estimates that moment from the latest ledger's close time and the network's target ledger time. The burn names the Base recipient and leaves the destination caller open, so any account can deliver it. It asks for standard finality: Circle offers no fast transfer from Stellar, whose standard attestation took 13 seconds on testnet, and charges no fee. The amount is in USDC's seven decimals and must end in a zero, since the message carries six and the burn would leave the seventh digit behind.

`authorizeSend` checks both signatures before anything reaches the chain, then simulates the signed allowance. It returns two invocations for the relay: the allowance, then the burn, which can only be prepared once the allowance has landed. The allowance passes for a holder with no USDC trustline or too little USDC, so such a holder is refused only when the burn is prepared, after the allowance has landed; the balance stays untouched. `attestation` reads Circle's sandbox on testnet and its production API on mainnet, by the burn's transaction; a burn Circle has not seen yet reads as pending. A burn from Stellar has standard finality and its attestation never expires, so `requestAttestationAgain` refuses it as `attestationNotExpired`.

Into Stellar, `receive` prepares `mint_and_forward` on Circle's CctpForwarder with the message and attestation; Circle relays nothing into Stellar, so the platform submits it. A recipient with no USDC trustline is refused as `trustlineMissing` in simulation, before the ledger, and the same message is delivered once the trustline exists. A message already minted is refused as `alreadyDelivered`. A Fast message carries the ledger it expires at, and once Stellar has reached that ledger Circle's TokenMessengerMinter refuses it with contract error 7117, which `receive` reports as `attestationExpired`. A message both minted and expired reads as `alreadyDelivered`, since the nonce is checked first.

`sentReceipt` reads the USDC that moved into the TokenMessengerMinter; `receivedReceipt` reads what the forwarder paid the recipient and, as the fee, what Circle minted to anyone else. Both are in seven decimals, ready for `reconcile`.

| Contract | Testnet | Mainnet |
|---|---|---|
| TokenMessengerMinter | `CDNG7HXAPBWICI2E3AUBP3YZWZELJLYSB6F5CC7WLDTLTHVM74SLRTHP` | `CAE2G5Z77UP7GYPYGFOWFGW7C7J6I4YP2AFGSADRKQY62SYUFLPNFTXL` |
| CctpForwarder | `CA66Q2WFBND6V4UEB7RD4SAXSVIWMD6RA4X3U32ELVFGXV5PJK4T4VSZ` | `CBZL2IH7F6BIDAA3WBNXYKIXSATJGMSW7K5P5MJ6STX5RXN47TZJDF5T` |

### Base, through Circle's CCTP

`baseBridge({ chainId, client })` takes a Base chain id and a viem public client for that chain. It bridges only to the Stellar chain of the same environment, and carries USDC through Circle's CCTP V2.

```ts
import { baseBridge, CHAIN_ID } from '@bwb-labs/sdk'

const bridge = baseBridge({ chainId: CHAIN_ID.BASE_TESTNET, client })
const quote = await bridge.quote({ destinationChainId: CHAIN_ID.STELLAR_TESTNET, amount })
if (!quote.success) return quote
const sent = await bridge.send({ holder, recipient, destinationChainId: CHAIN_ID.STELLAR_TESTNET, amount, maxFee: quote.data.maxFee })
```

- `quote` asks Circle for its Fast allowance and fee. When the allowance covers the amount it quotes Fast, capped at Circle's fee rounded up to the next unit, in about 10 seconds; otherwise Standard, with no fee, in about 26 minutes.
- `send` returns one batch for one user operation: the USDC allowance to Circle's token messenger, then `depositForBurnWithHook`. The batch is an ERC-7579 batch execution, `abi.encode((address target, uint256 value, bytes callData)[])`, and its `hash` is the batch's keccak-256, which identifies it and is not what the holder signs. The burn names `CctpForwarder` as both its recipient and its destination caller, and its hook data names the holder's Stellar account. A burn whose fee cap is not below its amount is refused as `contractRefused`, since the token messenger would revert it. It burns Fast unless the allowance is short or `maxFee` is below the Fast fee. The send expires 30 minutes after it is prepared, as a Stellar send does.
- `authorizeSend` takes the one signature over the holder's user operation and returns one submission, `abi.encode(bytes batch, bytes signature)`. It refuses a burn that does not go to `CctpForwarder` as `send` built it. The wallet provider builds the user operation and its hash, so the SDK checks the signature's count, the batch and the expiry, never the signer.
- `checkSendIntoStellar({ chainId, payload, recipient })` refuses a batch as `invalidRecipient` unless its one burn goes to Stellar with `CctpForwarder` as recipient and destination caller and hook data that forwards to `recipient` and nothing else, and as `unexpectedAuthorization` when the batch is anything but the USDC allowance followed by a burn of that same amount. Any other value loses the funds, so the batch is checked again before it is relayed.
- `attestation` reads Circle's message and attestation by the burn's transaction hash; a burn Circle has not seen or not confirmed is `pending`.
- `requestAttestationAgain` reads Circle's message for the burn and asks Circle to attest it again, `POST /v2/reattest/{nonce}` with the nonce Circle gave the message. Call it once the destination's `receive` has refused the message as `attestationExpired`: a Fast attestation expires at a Stellar ledger, and Circle issues a new one with a later expiration on request. A burn Circle has not attested yet, or one with standard finality, is refused as `attestationNotExpired` and Circle is not asked. The call does not read the Stellar ledger, so it asks for any attested Fast burn, and Circle's refusal comes back as `providerRefused`. Circle gets ten seconds to answer each call, the attestation read included, after which it reads as `providerUnavailable`. After a request, `attestation` may still answer the earlier message and attestation, which `receive` refuses again, until Circle has issued the new ones; one request is enough. Until the message changes, give `standingOf` the attestation as `pending`, since the earlier one cannot be delivered.
- `receive` prepares `receiveMessage` on Circle's message transmitter as a batch of one call, which anyone may send since a burn into Base leaves the destination caller open. A message whose nonce Base has already used is refused as `alreadyDelivered`. A message that carries an expiration block is refused as `attestationExpired` once Base has reached that block, as the token messenger would revert it; a burn from Stellar has standard finality and carries none, so its delivery reads no height.
- `sentReceipt` reads the burn's amount, and `receivedReceipt` the amount minted and the fee Circle kept, at six decimals, for `reconcile`.

| Contract | Base Sepolia | Base |
|---|---|---|
| USDC | `0x036CbD53842c5426634e7929541eC2318f3dCF7e` | `0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913` |
| TokenMessengerV2 | `0x8FE6B999Dc680CcFDD5Bf7EB0974218be2542DAA` | `0x28b5a0e9C621a5BadaA536219b3a228C8168cf5d` |
| MessageTransmitterV2 | `0xE737e5cEBEEBa77EFE34D4aa090756590b1CE275` | `0x81D40F21F12A8F0E3252Bccb954D722d4c464B64` |
| CctpForwarder, on Stellar | `CA66Q2WFBND6V4UEB7RD4SAXSVIWMD6RA4X3U32ELVFGXV5PJK4T4VSZ` | `CBZL2IH7F6BIDAA3WBNXYKIXSATJGMSW7K5P5MJ6STX5RXN47TZJDF5T` |

## Usage

```ts
import { connect, createRelay, NETWORK, privySigner, usdcOf, walletOpeningOperations } from '@bwb-labs/sdk'

const rpc = connect({ network: NETWORK.TESTNET, rpcUrls: [alchemyUrl, 'https://soroban-testnet.stellar.org'] })
const sponsor = privySigner(privy.wallets(), { walletId: sponsorWalletId, address: sponsorAddress })
const relay = createRelay({ rpc, sponsor })

const prepared = await relay.prepareForSigners({
  source: channelAddress,
  operations: walletOpeningOperations({
    address: investorAddress,
    sponsor: sponsor.address,
    asset: usdcOf(NETWORK.TESTNET).asset,
    opensAccount: true,
  }),
  timeBound: Math.floor(Date.now() / 1000) + 180,
})
// The investor signs prepared.data.hash in the browser with their embedded wallet.
const submitted = await relay.submitSigned({
  envelope: prepared.data.envelope,
  signatures: [{ address: investorAddress, signature }],
  platformSigners: [channel, sponsor],
})
```

A channel is leased to one envelope at a time, so concurrent envelopes never share a sequence number. The caller keeps a channel leased until its envelope's time bound when the relay answers `submissionFailed`.

## Testnet configuration

| Setting | Value |
|---|---|
| Network | Stellar testnet, `Test SDF Network ; September 2015` |
| RPC endpoints, in order | Alchemy's Stellar testnet endpoint, then `https://soroban-testnet.stellar.org` |
| Sponsor | [`GBWAEFXNZ45DTLZNDTI4UY65OX2BPWYQ6MIDTH5IS4XTQ3RMWVHQ7NXZ`](https://stellar.expert/explorer/testnet/account/GBWAEFXNZ45DTLZNDTI4UY65OX2BPWYQ6MIDTH5IS4XTQ3RMWVHQ7NXZ) |
| Channels | [`GCVR7GJG…`](https://stellar.expert/explorer/testnet/account/GCVR7GJGE3UQJJYJO5CTWXLSL2RTH6BEWNZYOXV743H7KUW4KDHYECNT), [`GAJDCR3I…`](https://stellar.expert/explorer/testnet/account/GAJDCR3IN4DWCSUBUZNGWSRHIQJVWYEIESRVAXGLLIPE7ZLP6IR2U776), [`GDU3CAV3…`](https://stellar.expert/explorer/testnet/account/GDU3CAV35P7ECHL3LH7MGK4CANH5YFHRYKMBWRI3FUBUGNBVTNFBYDOY), [`GAK25MX7…`](https://stellar.expert/explorer/testnet/account/GAK25MX77HDIC7QREV67IQ6RVJFPLMCQHNGQ2LCPVEDVJQQWAPM5RAKW), [`GBTOAPT5…`](https://stellar.expert/explorer/testnet/account/GBTOAPT5J7I2VJGQE3DU75TMGREVHEHDJ7GKDTJ2XSX33IBTOAEHOQ4T) |
| Platform deployer | [`GCSWSNEMQ7GBTBADWHO3KRWNAHXKBNF7JWSODOVRPZWJOFQMNPVNI73Z`](https://stellar.expert/explorer/testnet/account/GCSWSNEMQ7GBTBADWHO3KRWNAHXKBNF7JWSODOVRPZWJOFQMNPVNI73Z) |
| Platform admin (pauser, upgrader) | [`GC7CI4BAER3PTFCAG6WRJ7WZI4DOWBN27RZQXDBFHBRRCCXQBSY4ZUHZ`](https://stellar.expert/explorer/testnet/account/GC7CI4BAER3PTFCAG6WRJ7WZI4DOWBN27RZQXDBFHBRRCCXQBSY4ZUHZ) |
| USDC | Circle's testnet USDC, issuer `GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5`, contract `CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA` |
| Offer allowlist | [`CDT4GEAJ5XEZUG2O5LZH6G6ZVJMDXC7K3WITDZJQ4FUIR2MZNKEHO6BE`](https://stellar.expert/explorer/testnet/contract/CDT4GEAJ5XEZUG2O5LZH6G6ZVJMDXC7K3WITDZJQ4FUIR2MZNKEHO6BE) |
| `offer-token` WASM hash | `a209117501d643638a1b434b38a5d8bb203394bdb98daa8678e82b6e231cadd0` |
| `offer-sale` WASM hash | `49edfc275630882ce01e9a190a84f0f833ad3e48183ddd17ea2487463b0af6bd` |
| Signing window | 180 seconds for a user's signature |

The sponsor, the channels and the deployer are keys Privy holds. BWB stores none of them.

## Reproduce

Bun 1.4.4, from `sdk/`:

```bash
bun install --frozen-lockfile
bun run typecheck
bun run test
```

`bun run test` runs the vitest suite; Bun's own `bun test` runner is not used.

The suites run against a stubbed Stellar RPC, so they need no network and no keys. CI runs the same commands on every pull request that touches `sdk/` ([workflow](../../.github/workflows/sdk.yml)).
