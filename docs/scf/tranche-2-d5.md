# SCF #45 · Tranche 2 · Deliverable 5 evidence

**Deliverable 5 — Cross-Chain Liquidity Engine.** This document takes each of D5's four completion criteria, as written in the [awarded submission](https://communityfund.stellar.org/submissions/rec8bhUAafIcSJUzA), and places next to it the records, transactions and tests that meet it.

Everything runs on Stellar testnet and Base Sepolia, with the sandboxes of Circle and of the payment providers. The source release is tag [`tranche-2`](https://github.com/BWB-Labs/bwb-stellar/tree/tranche-2).

## What was delivered

The engine moves native USDC between Base and Stellar in both directions, for a person's wallet and for an organization's treasury. The holder authorizes the transfer and keeps custody of the USDC until it is burned. The platform then fetches Circle's attestation and delivers the message. Deliveries to Stellar go through Circle's [`CctpForwarder`](https://stellar.expert/explorer/testnet/contract/CA66Q2WFBND6V4UEB7RD4SAXSVIWMD6RA4X3U32ELVFGXV5PJK4T4VSZ).

### What changed from the awarded text

- **Reais are apart.** The engine moves USDC and does not exchange it for reais, so no Avenia ticket is part of a transfer. Deposits and withdrawals in reais are operations of their own, each with its own ticket.
- **The Avenia adapters.** They were built and used on testnet: a quote, a ticket, the payment on Base, Avenia's signed messages and the state it reported. Six paid withdrawals are under criterion 2, and the [export of D4](evidence/d4/brl-operations.json) holds 64 operations with Avenia, whatever their outcome. Pods has since taken Avenia's place behind the same interface, and nothing in the transfer of USDC changed with it.
- **No refund.** A burn that fails moves nothing, so there is nothing to give back. A burn that lands ends in a delivery: Circle's message stays deliverable, and an attestation that expires is issued again.

The accounts are the team's own test accounts. The person in the tables is also one of the holding's two officers.

## Criterion 1 — met ✅

> Published Base source transaction, Circle message hash/attestation, Stellar destination transaction, and explorer links demonstrate a reconciled Base-to-Stellar testnet transfer through CctpForwarder.

### Evidence

| | A person's wallet | A holding's treasury, two officers |
|---|---|---|
| Transfer id | `k576whccjcay9032hfvf30m4kh8mjgj5` | `k576pvk474tapf4f6bfm73dcgx8mkde3` |
| Burn on Base | [`0x7d5a2c5d…`](https://base-sepolia.blockscout.com/tx/0x7d5a2c5dedbe5b57c49498897c2f9ddce26ee6e61bc2e89cb9c94ccb4751158d) | [`0x5277e59c…`](https://base-sepolia.blockscout.com/tx/0x5277e59c6778330b8276b412c6d72ce9d8b477e882e9c9c9be2210bebe9ff145) |
| Circle message hash | `0x2753140676eef74104a2ac3b65297697d1e1f2d4114eb253ba82ce1d6b931182` | `0x4cc095eb6cd6065d0e6f3dde535f9a437e8ee2ef6db24cb7d9368f7b36f7f3b5` |
| Circle attestation | [complete](https://iris-api-sandbox.circle.com/v2/messages/6?transactionHash=0x7d5a2c5dedbe5b57c49498897c2f9ddce26ee6e61bc2e89cb9c94ccb4751158d) | [complete](https://iris-api-sandbox.circle.com/v2/messages/6?transactionHash=0x5277e59c6778330b8276b412c6d72ce9d8b477e882e9c9c9be2210bebe9ff145) |
| Delivery on Stellar | [`e1fe463e…`](https://stellar.expert/explorer/testnet/tx/e1fe463e4619f22cdcb17fb4fa8dc904859dd04db79083e9d651b9dbb8d1f1f3) | [`ffdf3db4…`](https://stellar.expert/explorer/testnet/tx/ffdf3db49019f845bd8398c4504de2639584affda2bc2c1111bbf7ae6a6f6f2c) |
| Left Base | 1.000131 USDC | 1.000131 USDC |
| Circle's fee | 0.000130 USDC | 0.000130 USDC |
| Arrived on Stellar | 1.0000010 USDC | 1.0000010 USDC |

| | |
|---|---|
| Video | [▶ Moving dollars between Stellar and Base](https://youtu.be/ymk02ofScGs) (3:17) |

The video shows a person's transfer each way. It was made on a preview of the application, so it is not one of the transfers above; its transactions are at the end of the video.

What left equals what arrived plus the fee, in both. The delivery invokes `CctpForwarder`, which mints the USDC and passes it to the holder in the same transaction.

### How to verify

Open the links. Circle's answer holds the message, its attestation and the fee (`feeExecuted`). The message hash is the keccak-256 of `message`, for example with Foundry:

```bash
cast keccak $(curl -s "https://iris-api-sandbox.circle.com/v2/messages/6?transactionHash=0x7d5a2c5dedbe5b57c49498897c2f9ddce26ee6e61bc2e89cb9c94ccb4751158d" | jq -r '.messages[0].message')
```

## Criterion 2 — met ✅, with the reais apart

> Equivalent public evidence demonstrates the reverse Stellar-to-Base flow and its eligible Avenia BRL settlement state.

### Evidence

**The Stellar-to-Base flow:**

| | A person's wallet | A holding's treasury, two officers |
|---|---|---|
| Transfer id | `k570rhznd6a7x02v54rsg4ymj18mk24t` | `k57d9y35ajxnrwgam5b8xrqqy18mksxz` |
| Burn on Stellar | [`ca7a3c2a…`](https://stellar.expert/explorer/testnet/tx/ca7a3c2a95d86f668f6f868bb88688f5780c57c4db86153bfc022d86f98d975d) | [`556392d7…`](https://stellar.expert/explorer/testnet/tx/556392d7373557a86df0fbd11468976b335a484f5af231523a455e983eeadd00) |
| Its fee-bump, the hash Circle knows it by | [`0be3490e…`](https://stellar.expert/explorer/testnet/tx/0be3490ed62cb0148519990c182ace640fa13e1b74b10732bbdb8f1749423c25) | [`2d6de5ff…`](https://stellar.expert/explorer/testnet/tx/2d6de5ffe6d6d81648e380b5636b60b6a9853870de7cf7cf946c5e0e28dcc37d) |
| Circle message hash | `0x8e71e5c102ed43aa0f51334afdc6520c33e8bd64e69165e5944b9c8b4b69a176` | `0x0266d8d40428000c5faa350f301f59cb2d7fbc63121655915c7c044140f53544` |
| Circle attestation | [complete](https://iris-api-sandbox.circle.com/v2/messages/27?transactionHash=0be3490ed62cb0148519990c182ace640fa13e1b74b10732bbdb8f1749423c25) | [complete](https://iris-api-sandbox.circle.com/v2/messages/27?transactionHash=2d6de5ffe6d6d81648e380b5636b60b6a9853870de7cf7cf946c5e0e28dcc37d) |
| Mint on Base | [`0xfe6eb9ea…`](https://base-sepolia.blockscout.com/tx/0xfe6eb9eafd122b305c41e06dc6f95819409579e205b194be5b04d4d4fdd80107) | [`0x53c2a3a4…`](https://base-sepolia.blockscout.com/tx/0x53c2a3a40a8ffa8967333d858b30bac0ee05fcea9971fb3a39f7b0e6bc61ea32) |
| Left Stellar | 1.0000000 USDC | 1.0000000 USDC |
| Circle's fee | 0 | 0 |
| Arrived on Base | 1.000000 USDC | 1.000000 USDC |

The transfer ends when the USDC reaches Base.

| | |
|---|---|
| Video | [▶ Moving a treasury's dollars with two officers](https://youtu.be/dneXZBW086U) (3:02) |

This one too was made on the preview, with its transactions at the end.

**The Avenia settlement** is shown by separate operations of the same two holders. In October 2026, two months before the transfers, each withdrew reais through Avenia's sandbox: they sent BRLA, a stablecoin in reais, on Base Sepolia, and Avenia reported the reais as paid through PIX.

| Holder | Time (UTC) | Payment on Base | Sent (BRLA) | Fee (BRLA) | Paid | Settlement |
|---|---|---|---|---|---|---|
| The person | 18 October, 00:45 | [`0x69a0a188…`](https://base-sepolia.blockscout.com/tx/0x69a0a188d0d9c71cc14106482ee0d7e5ee9de527f6bdd7339c9a76ee822af0ea) | 5.207956 | 0.207954 | R$ 5.00 | Paid |
| The person | 18 October, 01:08 | [`0x038099f5…`](https://base-sepolia.blockscout.com/tx/0x038099f5347391a6a1943ac51bbcd0c888a6c01f213b26f57629dd7cdd721c2e) | 5.207967 | 0.207965 | R$ 5.00 | Paid |
| The holding | 18 October, 22:21 | [`0x86afa1f3…`](https://base-sepolia.blockscout.com/tx/0x86afa1f3a3fa86216e637ef3bf3c506ed0dd0c9a9f8d0c72acbf64a921605ad0) | 10.210434 | 0.210433 | R$ 10.00 | Paid |
| The holding | 19 October, 00:13 | [`0xa66e2193…`](https://base-sepolia.blockscout.com/tx/0xa66e219350b8ee49bbfac4a986d5a559a334ab6d03b3b0627accaa21b8a94637) | 10.210477 | 0.210475 | R$ 10.00 | Paid |
| The holding | 19 October, 00:23 | [`0x3af25a7d…`](https://base-sepolia.blockscout.com/tx/0x3af25a7dfae35eeef255a362c59a6133708b5b623c86f27ca57845b3fdada595) | 10.210473 | 0.210472 | R$ 10.00 | Paid |
| The holding | 19 October, 00:32 | [`0xb07d445d…`](https://base-sepolia.blockscout.com/tx/0xb07d445d312dc3baa4bbea7e61aee679c7ebc2b3b89aba293b353404b1ef21f0) | 25.217970 | 0.217968 | R$ 25.00 | Paid |

The wallets that sent the BRLA are the ones the USDC reached in the transfers above. Nothing was exchanged between the two: no USDC of a transfer became the BRLA of a withdrawal.

[`evidence/d5/withdrawals.json`](evidence/d5/withdrawals.json) holds these six, each with its Avenia ticket, and its [schema](evidence/d5/withdrawals.schema.json). It lists only withdrawals that were paid. The same holders also made withdrawals that were refused, expired or failed.

## Criterion 3 — met ✅, with the Avenia tickets in their own records

> A redacted append-only export and public schema reconcile quote, authorization, Avenia ticket, source transaction, CCTP identifiers, destination transaction, and terminal balance under one durable transfer ID.

### Evidence

[`evidence/d5/transfers.json`](evidence/d5/transfers.json) holds every conversion on record in the platform's testnet deployment, from the first on 21 December 2026 to the export on 22 December 2026, whatever its outcome. [`transfers.schema.json`](evidence/d5/transfers.schema.json) describes each field. Testnets reset from time to time and take their transactions with them, so the export also keeps the amounts, the times and Circle's message hash.

| State | Base to Stellar | Stellar to Base | What moved |
|---|---|---|---|
| Confirmed | 18 | 14 | The USDC arrived |
| Expired | 5 | 1 | Nothing: the quote ran out before every signature came in |
| Canceled | 2 | 1 | Nothing: the treasury's officers called it off |
| Failed | 0 | 2 | Nothing: the burn was never sent |
| **Total** | **25** | **18** | |

- **One id.** The quote, the signatures, the burn, Circle's message, the delivery and the final amounts sit in one record, under the transfer id given when the quote is accepted.
- **Terminal balance.** Each confirmed record gives what left one balance, what reached the other and what Circle kept, each in its own decimals. The fee is Circle's own figure, read from its API.
- **Avenia ticket.** A transfer of USDC has none. Each withdrawal of criterion 2 joins the ticket, the payment on Base, the fee and the reais paid under an id of its own, in [`withdrawals.json`](evidence/d5/withdrawals.json).
- **Append-only.** All 43 transfers have ended, and a transfer that ended does not change state. A later export adds records.
- **Redacted.** Holders appear under pseudonyms. Signatures, names and the ids of accounts and organizations are left out.
- **Deliveries.** Every confirmed transfer has one delivery on record, with no retry. Two deliveries to Stellar did not come from this deployment's relay, because anyone may deliver a message Circle attested. Each was recorded once.

### How to verify

```bash
cd stellar/sdk
bun install --frozen-lockfile
bunx vitest run test/evidence.test.ts
```

[The test](../../stellar/sdk/test/evidence.test.ts) checks the export against its schema, that each transfer has one record, that no transaction and no Circle message appears twice, and that what left equals what arrived plus Circle's fee, using the SDK's own `reconcile`. For the withdrawals of criterion 2, it checks that each was paid once, that the reais paid are what was sent less the fee, to the cent, and that the holder also has a transfer from Stellar to Base.

## Criterion 4 — met ✅, refund does not apply

> Public CI covers six-to-seven-decimal USDC normalization, duplicates/replay, expired quotes, timeout, retry, refund, and incomplete transfers.

### Evidence

The bridge is part of [`@bwb-labs/sdk`](../../stellar/sdk), which the platform runs. Its tests run in the [SDK workflow](../../.github/workflows/sdk.yml) ([run on `main`](https://github.com/BWB-Labs/bwb-stellar/actions/runs/50932845710)).

| Scenario | Tests | What they show |
|---|---|---|
| Six and seven decimals | [`bridge.test.ts`](../../stellar/sdk/test/bridge.test.ts): `rescale`, `reconcile` | Six decimals become seven and back, and an amount that would lose its seventh digit is refused |
| Duplicates and replay | [`base/bridge.test.ts`](../../stellar/sdk/test/base/bridge.test.ts) and [`stellar/bridge.test.ts`](../../stellar/sdk/test/stellar/bridge.test.ts): `receive` | A message already minted reads as already delivered |
| Expired quotes | [`bridge.test.ts`](../../stellar/sdk/test/bridge.test.ts): `standingOf`; [`base/bridge.test.ts`](../../stellar/sdk/test/base/bridge.test.ts): `authorizeSend` | A quote nobody signed in time expires with the balance untouched, and a send past its expiry is refused |
| Timeout | [`cctp.test.ts`](../../stellar/sdk/test/cctp.test.ts): `requestAttestationAgain`; [`bridge.test.ts`](../../stellar/sdk/test/bridge.test.ts): `standingOf` | A request Circle does not answer within ten seconds is given up as unavailable, and a delivery whose answer timed out stays on its way and counts as an attempt |
| Retry | [`bridge.test.ts`](../../stellar/sdk/test/bridge.test.ts): `standingOf`; [`cctp.test.ts`](../../stellar/sdk/test/cctp.test.ts): `requestAttestationAgain` | A stopped delivery starts a new round, and an expired attestation is asked for again |
| Incomplete transfers | [`bridge.test.ts`](../../stellar/sdk/test/bridge.test.ts): `standingOf` | A burn not delivered yet stays on its way even after its quote expired, and amounts that do not reconcile go to staff |
| Refund | None | The mechanism has no refund, because a burn that lands can always be delivered. The nearest case, a burn that fails, leaves the balance untouched ([`bridge.test.ts`](../../stellar/sdk/test/bridge.test.ts): `standingOf`) |

### How to verify

```bash
cd stellar/sdk
bun install --frozen-lockfile
bunx vitest run test/bridge.test.ts test/cctp.test.ts test/base/bridge.test.ts test/stellar/bridge.test.ts
```
