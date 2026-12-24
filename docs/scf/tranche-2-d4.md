# SCF #45 · Tranche 2 · Deliverable 4 evidence

**Deliverable 4 — Compliance Eligibility and BRL Settlement Orchestration Testnet.** This document takes each of D4's four completion criteria, as written in the [awarded submission](https://communityfund.stellar.org/submissions/rec8bhUAafIcSJUzA), and places next to it the schemas, records, transactions and tests that bear on it. Where part of an operation was simulated, the page says which part.

Everything runs on testnets, with the sandboxes of the identity and payment providers. The source release is tag [`tranche-2`](https://github.com/BWB-Labs/bwb-stellar/tree/tranche-2).

## What was delivered

- **Verification states.** The platform keeps states of its own, and each identity provider is translated into them.
- **Ramps behind one interface.** Avenia was the first provider of reais and Pods is the current one. The way in and out of BRS on Stellar is a third route behind the same interface.
- **Provider messages.** Avenia's messages were accepted only after their signature was checked. A message from Pods is taken as a hint: the platform reads the state back from Pods before anything changes. A message that arrives twice changes nothing.
- **Reconciliation.** Each settled operation records both sides, the reais and the tokens, and the fee. A movement on chain is recorded once, whichever report of it comes first.

The platform's code is private. The records, schemas and tests below are what a reader can check.

| Criterion | Status |
|---|---|
| 1. Verification states control access | Met |
| 2. Reais joined to Stellar states | Met, with the PIX simulated |
| 3. Public CI over the six cases | Met: three cases on operations in reais, three on operations in USDC |
| 4. No personal data on Stellar | Met |

## Criterion 1 — met ✅

> Public interface schemas and anonymized fixtures demonstrate that normalized verification states control offering access.

### Evidence

The platform keeps verification states of its own, whatever the identity provider calls them. [`access.schema.json`](evidence/d4/access.schema.json) defines each state, the answer to an operation and the reason of a refusal. [`access.json`](evidence/d4/access.json) holds the answers: 48, one for each operation in each state.

| State | A person | An organization |
|---|---|---|
| None, incomplete, pending, rejected | Refused in all four operations | Refused in all four operations |
| Approved | Allowed in all four | Allowed in all four |
| Suspended: approved before, has to verify again | Refused in all four | Does not exist |
| Expired | Does not exist | Refused in all four |

The operations are an investment in an offering, a deposit and a withdrawal in reais, and a conversion of USDC between Base and Stellar.

**Where the answers come from.** The platform's code is private. A script put a made-up person or organization in each state in a test database, called the functions the platform itself uses for each operation, and wrote down what they answered. No rule was written for this document.

**In the testnet records.** All 21 purchases in the [export of D3](evidence/d3/offerings.json) and all 32 transfers that moved USDC in the [export of D5](evidence/d5/transfers.json) were started by holders whose verification was approved at that moment. The verification records themselves are not published.

**On Stellar.** The sale contract refuses an investor who has no limit on the allowlist, and the platform writes that limit when it approves a verification. The refusal is step 4 of the [Tranche 1 demonstration](tranche-1-d2.md#criterion-2--met-).

### How to verify

```bash
cd stellar/sdk
bun install --frozen-lockfile
bunx vitest run test/evidence.test.ts
```

[The test](../../stellar/sdk/test/evidence.test.ts) checks the answers against the schema, that no question is missing or answered twice, and that an operation is allowed in the approved state and in no other.

**What this does not show.** The awarded scope also names manual review, which is not a state of its own yet: before an approval, a review that a person does at the provider reads as pending. The code that gives these answers is not public, so a reader can check the recorded answers and cannot run them again.

## Criterion 2 — met ✅, with the PIX simulated

> Testnet transaction links and redacted reconciliation exports join BRL deposit/withdrawal records to terminal Stellar states.

### Evidence

On 23 December 2026, two holders, both test accounts of the team, deposited and withdrew reais on Stellar testnet, in [BRS](https://stellar.expert/explorer/testnet/asset/BRS-GDEIXKPKSWNJNZ6LUN6DLGHKXFHSDIVHST47ZWALZYGNXNJ2ZQQ6R4G6), a stablecoin in reais. Nine operations ended confirmed, each joined to one Stellar transaction:

| Operation | Holder | Time (UTC) | PIX, simulated | BRS moved on Stellar | Transaction |
|---|---|---|---|---|---|
| Deposit, confirmed | person 8 | 17:57:23 | R$ 10.00 | 10 BRS | [`09221d17…`](https://stellar.expert/explorer/testnet/tx/09221d170422a92af4e88d3f0edb4378fd186ab6e0aa7b2cb205c9df127339bd) |
| Deposit, confirmed | person 10 | 18:02:18 | R$ 10.00 | 10 BRS | [`f91e46fb…`](https://stellar.expert/explorer/testnet/tx/f91e46fbdebfeb66e73fbbb68ed414ebfb2cf7cca0f6e6b17b4e503dee3b984f) |
| Withdrawal, confirmed | person 10 | 18:03:23 | R$ 10.00 | 10 BRS | [`7628f4cf…`](https://stellar.expert/explorer/testnet/tx/7628f4cf36908a310c10960555aadc399e90a98e28454ffd8b5eda5755a1383b) |
| Deposit, confirmed | person 8 | 18:07:48 | R$ 10.00 | 10 BRS | [`e5e1a441…`](https://stellar.expert/explorer/testnet/tx/e5e1a4415692b4dd874f4584b9b8b142ff59420ef058ee8a3c630dd09a20fedd) |
| Withdrawal, confirmed | person 8 | 18:09:38 | R$ 10.00 | 10 BRS | [`d1c4b4e5…`](https://stellar.expert/explorer/testnet/tx/d1c4b4e5d346a46748b6873c5c7e6966cc41702b6299f5d5f043d2928b9aebe6) |
| Deposit, confirmed | person 10 | 18:56:48 | R$ 10.00 | 10 BRS | [`2f92acd1…`](https://stellar.expert/explorer/testnet/tx/2f92acd15a857abff103e3394e7d1c2269aa97bbbfe8fb92b09b77d66995649c) |
| Withdrawal, confirmed | person 10 | 18:57:43 | R$ 10.00 | 10 BRS | [`f9a7f570…`](https://stellar.expert/explorer/testnet/tx/f9a7f57058ad74814717b36c6363593f333069d24bc3965cc5969ff349dca812) |
| Deposit, confirmed, in the video | person 10 | 19:32:53 | R$ 10.00 | 10 BRS | [`861f184a…`](https://stellar.expert/explorer/testnet/tx/861f184a3fcd57fc725edb0c165eb9e5e9dfceebdcbad2dc23339cf4e4a35744) |
| Withdrawal, confirmed, in the video | person 10 | 19:33:48 | R$ 10.00 | 10 BRS | [`783d79bf…`](https://stellar.expert/explorer/testnet/tx/783d79bf9d1a217b906d94e0903b4428493040fb240bec1e3e227ac1574d5af3) |

| | |
|---|---|
| Video | [▶ Reais on Stellar: a deposit and a withdrawal](https://youtu.be/_khX80sZoSw) (2:49) |

The video was made on a preview of the application. It shows the last two operations of the table, from the amount to the receipt, and then their transactions on the explorer.

**The token.** It is the testnet BRS of its official issuer, [Nora Finance](https://docs.nora.finance/integrate/addresses). BWB reaches BRS through Pods, its ramp provider, which is integrated with Nora.

**What is simulated, and why.** No provider's sandbox mints or burns BRS on Stellar for a PIX yet: Nora's own documentation, on the page above, says that its API has no direct mint or burn there. So on testnet the platform plays the provider's part. It simulates the PIX messages, in and out, and no reais were paid or received. The holder goes through the steps planned for production: the quote, the PIX code or the confirmation, the transfer and the receipt. The transfers of BRS are real: the platform's account sends the BRS of a deposit and receives the BRS of a withdrawal. Each operation is confirmed only after the platform reads its transfer on the network.

Two more deposits and two more withdrawals were left open on the same day. They expired and moved nothing.

[`brl-operations.json`](evidence/d4/brl-operations.json) holds these thirteen records, marked with the chain `stellar` and the provider `simulated`. It also holds every deposit and withdrawal between reais and a stablecoin in reais that was ordered in this testnet deployment on Base Sepolia from 13 October to 4 December 2026, whatever its outcome. Those ran in the sandboxes of Avenia, no longer the platform's provider, and of Pods. The same wallets received other deliveries of Avenia's test BRLA in those weeks, at least 24, with no order in this deployment. They are not in the file. Three deposits in pBRL started there on 23 December are left out, because the records on Base were exported the day before. All three expired and none was confirmed: they name no transaction, and no reason beyond the deadline. Each record joins what the holder asked for, what was due, the fee, the final state and the transaction that moved the tokens, as its [schema](evidence/d4/brl-operations.schema.json) defines.

Both chains together:

| Final state | Deposits | Withdrawals | Tokens moved |
|---|---|---|---|
| Confirmed | 27 | 12 | In all 39 |
| Failed | 22 | 12 | In 10 withdrawals |
| Expired | 7 | 8 | None |
| Rejected | 2 | 3 | None |
| **Total** | **58** | **35** | **49 transactions** |

In those ten failed withdrawals, all on Base, the holder had already sent the stablecoin when the withdrawal failed. In nine the provider reported the payment in reais as failed, and in one it reported nothing. The records link no return of the stablecoin.

Some of the transactions on Base:

| Operation | Provider | Asked | Transaction |
|---|---|---|---|
| Deposit, confirmed | Avenia | 500 BRLA | [`0xe9c80882…`](https://base-sepolia.blockscout.com/tx/0xe9c808825134cf979e7032e2cf793a3c775f916800fd5fe514936a5098440409) |
| Deposit, confirmed | Pods | 1,000 pBRL | [`0xfbbc1214…`](https://base-sepolia.blockscout.com/tx/0xfbbc1214fa17d6f2286d62a71a09d425526f1e557ec3bc5213944145dacd1470) |
| Withdrawal, confirmed | Avenia | R$ 25.00 | [`0xb07d445d…`](https://base-sepolia.blockscout.com/tx/0xb07d445d312dc3baa4bbea7e61aee679c7ebc2b3b89aba293b353404b1ef21f0) |
| Withdrawal, confirmed | Pods | R$ 10.00 | [`0xec2ae8f0…`](https://base-sepolia.blockscout.com/tx/0xec2ae8f0092c297aec7820d72ad564a075db2da9c52acc5acca3aa66a10c5fb1) |
| Withdrawal, failed after the BRLA was sent | Avenia | R$ 50.00 | [`0xef342369…`](https://base-sepolia.blockscout.com/tx/0xef34236948e175463bc508324e92beacef0b8c2e8ce08515a349514b697bc205) |

Holders appear under the pseudonyms of the D3 and D5 exports. PIX keys, bank details, tax numbers and the providers' own ids are left out.

### How to verify

Open a transaction above and compare its transfer with the amounts of the record that names it. For the nine on Stellar, [the test](../../stellar/sdk/test/evidence.test.ts) of criterion 1 does the same over the saved copies of criterion 4: each one is a single payment of BRS, in the amount of its record, between the platform's account and the account of that holder.

## Criterion 3 — met ✅, three cases on operations in USDC

> Public CI covers failed, expired, rejected, refunded, duplicate, and retried operations without state loss.

### Evidence

The [SDK workflow](../../.github/workflows/sdk.yml) runs [the test](../../stellar/sdk/test/evidence.test.ts) over the export of criterion 2. It reads what happened on testnet and does not run the platform's code. It checks that each operation has one record and one final state, that no transaction serves two operations, that a confirmed one gives what was asked for what was due less the fee, to the cent, that nothing moved in an expired or rejected one, and that a failed withdrawal is never reported as paid.

| Case | Operations in reais on record | What public CI checks |
|---|---|---|
| Failed | 22 deposits, 12 withdrawals | The records, in this test |
| Expired | 7 deposits, 8 withdrawals | The records, in this test |
| Rejected | 2 deposits, 3 withdrawals | The records, in this test |
| Refunded | None | Investments in USDC: each one refunded is paid back once, in full, over the [export of D3](evidence/d3/offerings.json) |
| Duplicate | None | Transfers of USDC: a message already minted reads as already delivered ([`base/bridge.test.ts`](../../stellar/sdk/test/base/bridge.test.ts) and [`stellar/bridge.test.ts`](../../stellar/sdk/test/stellar/bridge.test.ts): `receive`) |
| Retried | None | Transfers of USDC: a stopped delivery starts a new round, and an expired attestation is asked for again ([`bridge.test.ts`](../../stellar/sdk/test/bridge.test.ts): `standingOf`; [`cctp.test.ts`](../../stellar/sdk/test/cctp.test.ts): `requestAttestationAgain`) |

No operation in reais on record was refunded, duplicated or retried, so public CI shows those three on the platform's operations in USDC. For reais, only the platform's private tests cover them.

### How to verify

Run the test as under criterion 1, or open the workflow's [runs on `main`](https://github.com/BWB-Labs/bwb-stellar/actions/workflows/sdk.yml?query=branch%3Amain). The tests of the last two cases run with `bunx vitest run test/bridge.test.ts test/cctp.test.ts test/base/bridge.test.ts test/stellar/bridge.test.ts`.

## Criterion 4 — met ✅

> The public evidence index demonstrates that no PII is written to the published Stellar transactions or contract events.

### Evidence

[`stellar-transactions.json`](evidence/d4/stellar-transactions.json) is the index: a copy of each of the 112 Stellar transactions that the evidence of D3, D4, D5 and D6 publishes, as the network recorded it, and its contract events. For six of them, older than the seven days the public RPC keeps, the events were gone and only the transaction is there.

[The test](../../stellar/sdk/test/published-transactions.test.ts) opens every copy and shows that:

- none is missing, and each one is the transaction the network signed, because its hash can be computed again from the copy;
- none has a memo;
- the only text in their calls, authorizations and events is addresses, asset names and 100 other names, all listed at the top of the file: functions, operations, events, their fields and states, and the names of the test vault and its strategy.

Before publishing, BWB also searched the same transactions for the names, e-mails, phone numbers, PIX keys, hashes of tax numbers and internal ids of the test accounts on record. It found none.

**What the chain does show.** The address of each holder, treasury and contract, the amounts and the times. An address is the same in every operation of its holder, a transfer between Base and Stellar shows the holder's address on both, and a purchase shows how much that address has invested in the month. None of this names anyone, and whoever knows whose address it is can follow it.

### How to verify

```bash
cd stellar/sdk
bun install --frozen-lockfile
bunx vitest run test/published-transactions.test.ts
```

Each copy can be compared with the transaction on the explorer, and with the public RPC while it serves it.
