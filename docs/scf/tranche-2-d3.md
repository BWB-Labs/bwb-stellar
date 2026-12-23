# SCF #45 · Tranche 2 · Deliverable 3 evidence

**Deliverable 3 — Distribution Attribution and Commissioning Engine.** This document takes each of D3's four completion criteria, as written in the [awarded submission](https://communityfund.stellar.org/submissions/rec8bhUAafIcSJUzA), and places next to it the rule, records, transactions and tests that meet it.

Everything runs on Stellar testnet. The source release is tag [`tranche-2`](https://github.com/BWB-Labs/bwb-stellar/tree/tranche-2).

## What was delivered

Each offering carries a split: the percentage of the raise that goes to the platform, the issuer, the tokenizer and each accredited office. Those percentages are the commissions. The officers of the tokenizer's treasury approve the distribution once, and the sale contract pays every share in one transaction. The "distributor" of the awarded text is the accredited office.

The awarded scope names four operations. Each one happens before the shares are paid, or pays them:

| Scope | What it is here |
|---|---|
| Approval | The officers approve the distribution, with its payees and amounts |
| Reversal | An investment is undone in its cooling-off window and leaves the raise. Its shares were not paid yet, so no commission has to be taken back |
| Cancellation | The sale is declared failed, so no share is ever paid |
| Refund | Every buyer of the failed sale is paid back |

A commission engine with rules by member, applied automatically, is a later step of the protocol.

## Criterion 1 — met ✅

> A tagged public release documents the attribution rule version and event-to-ledger mapping.

### Evidence

- [Split rule, version 1](../../stellar/docs/split-rule.md): how the percentages are set, which offices an investment credits, who may change them and when they are fixed. Its last section maps each contract event to the ledger entry it makes.
- [Interface, section 8](../../stellar/docs/interface.md#8-grant-vocabulary-and-aum-inputs): what each event means.

### How to verify

Read the rule next to an event it maps: the `payment_withdrawn` events of a distribution under criterion 2 are on the transaction's page on the explorer, and the export holds the entry made from each.

## Criterion 2 — met ✅

> Published anonymized fixtures and Stellar event references reproduce single, idempotent commission entries and reversals.

### Evidence

[`evidence/d3/offerings.json`](evidence/d3/offerings.json) holds every offering with a sale contract on Stellar from the records of two testnet deployments: the platform's, taken on 22 December 2026, and those of a preview of the application, taken on 23 December 2026. The preview started from the same accounts, and the demonstrations were recorded on it. [`offerings.schema.json`](evidence/d3/offerings.schema.json) describes each field. People and holdings appear under pseudonyms and organizations by their role. Every ledger entry names its transaction and the position of its event in it. Testnet resets from time to time and takes its transactions with it, so the export also keeps their amounts and times.

**The commission entries.** One distribution paid five parties, two accredited offices among them. The sale is [`CCDPXYUT…`](https://stellar.expert/explorer/testnet/contract/CCDPXYUTMSTBVCV5YQMG66MGIKWYM5IALAPN3SRUAQTNO62HP7F4UP7C), with 4 units sold for 4 USDC.

| Step | Transaction | Events of the sale |
|---|---|---|
| The sale finishes | [`ea4741f6…`](https://stellar.expert/explorer/testnet/tx/ea4741f6c6f2bf6695990a8c952575aed7403317b5af576d457e7975559a3502) | `finalized` |
| The units are delivered | [`30223ef4…`](https://stellar.expert/explorer/testnet/tx/30223ef4808056a1a3717567841d6ff1704aee9421a196928697967badd56a4c) | `released`, one per buyer |
| The shares are paid | [`e86a06fd…`](https://stellar.expert/explorer/testnet/tx/e86a06fdf90c152c09ebc1063642917f7f66af5ae21f28799c3265b3b3afa5c3) | `payment_withdrawn`, one per payee |

| Payee | Percentage | Paid (USDC) | Event |
|---|---|---|---|
| Platform | 0.15% | 0.0060000 | 0:0 |
| Issuer | 91% | 3.6400000 | 0:2 |
| Accredited office 2 | 3% | 0.1200000 | 0:4 |
| Tokenizer | 3.85% | 0.1540000 | 0:6 |
| Accredited office 1 | 2% | 0.0800000 | 0:8 |
| **Total** | **100%** | **4.0000000** | |

The tokenizer set these percentages for this offering, the offices' included. They are not the defaults of the rule. No investment of this sale credits an office, so it shows the payment and the second run shows the attribution. The event is the USDC `transfer` each entry is read from, and the `payment_withdrawn` of the same payee follows it.

**A second run, with the suggested split.** On 23 December 2026 another offering, on the preview, went through the same steps with the split the platform suggests. The sale is [`CAULE2JM…`](https://stellar.expert/explorer/testnet/contract/CAULE2JM6BPVH77AD2G27GPGGFKWT3LV32AXXYVOK6PBHHQPJ6OZDNB4): 3 of its 4 units were sold for 3 USDC, to one client of each office.

| Step | Transaction |
|---|---|
| Video | [▶ Two offices paid by the sale contract](https://youtu.be/trSy-KuQ7co) (3:56) |
| Client of accredited office 1 buys 1 unit | [`79486b5c…`](https://stellar.expert/explorer/testnet/tx/79486b5c11a9604ea6c2e0a751f32397e4c0fd33f6456aece6a60aebdb39d40e) |
| Client of accredited office 2 buys 2 units | [`5829cf82…`](https://stellar.expert/explorer/testnet/tx/5829cf8219d2eba5ab48182d150aabf632cf46a3c846a396362479ecc8dba17b) |
| The sale is closed | [`49bb6983…`](https://stellar.expert/explorer/testnet/tx/49bb6983d2a858acd27aae92298b9d9e2e4459dd8cf4f836c7daeb62b93b3fc0) |
| The sale finishes and the unsold unit is burned | [`80cb92e6…`](https://stellar.expert/explorer/testnet/tx/80cb92e6de3f600d5d66baa0aadad432b4356ebde45eaf162caccf51dd8bb48a) |
| The units are delivered | [`223818b0…`](https://stellar.expert/explorer/testnet/tx/223818b06db3b6a99499d80ac8b37ff3c85ec8aabd2652d074cde11b71c162bc) |
| The shares are paid | [`a459654f…`](https://stellar.expert/explorer/testnet/tx/a459654fc3f9acefdab7ed46f666b19f678ed18f617d4105234828148f84eceb) |

The video starts after the two purchases. It shows the sale being closed, the split, the approval, the payment, and the income of each office's treasury.

| Payee | Percentage | Paid (USDC) |
|---|---|---|
| Platform | 0.15% | 0.0045000 |
| Issuer | 94% | 2.8200000 |
| Accredited office 2 | 1.5% | 0.0450000 |
| Accredited office 1 | 1.5% | 0.0450000 |
| Tokenizer | 2.85% | 0.0855000 |
| **Total** | **100%** | **3.0000000** |

The application cuts amounts to whole cents, so on film each office's share reads $0.04 and the platform's $0.00. The transaction has the exact amounts.

Earlier that day a first take of the same demonstration had paid another sale, [`CBV6X3KA…`](https://stellar.expert/explorer/testnet/contract/CBV6X3KARVVGCUJZBZXEI2RU3DG5E6MZQ2HDXRXOE6N6N6CSBQC2BDBK), in the same amounts to the same five parties ([`995e1c0e…`](https://stellar.expert/explorer/testnet/tx/995e1c0edeb1af5e55579010db3d62c07c3937741219c21fcc900bec08dce44e)). It was not published, and the sale stays in the export.

These are the team's own test accounts: one of the buyers owns both offices and is the only signer of four treasuries, the issuer's, the tokenizer's and the two offices'. A treasury with two signers is in the [evidence of D5](tranche-2-d5.md). Both buyers were active clients of their office when the distribution was proposed. In the export, each investment names the office it credits, and in both sales the two offices paid are those two.

This sale and the preview's three others ran on a test build of the sale contract that accepts a cooling-off window of five minutes. The released contract accepts no less than one day, and that minimum is the only difference between the two: building [`offer-sale`](../../stellar/contracts/offer-sale) with `MIN_COOLING_OFF_SECS` at 300 gives the WASM these sales run, `6faaa19ef07eed994efad8f10f99adc57159054afe0124d730d7fb7f978c2f14`. In the export they are the sales with `coolingOffSeconds` at 300.

**The reversals.**

| Operation | Transaction | What the ledger records |
|---|---|---|
| Investment undone in its cooling-off | [`4a724a83…`](https://stellar.expert/explorer/testnet/tx/4a724a83ba8fe34e944bf2ebcd52cf722ea19c9aa2815aacde662470f3844fcd) | 1 USDC back |
| Investment undone in its cooling-off | [`fbc1a572…`](https://stellar.expert/explorer/testnet/tx/fbc1a572991fb39a2d108aa7ba6039896caf9cbcfb483eeb2c896d79fa9e8681) | 1 USDC back |
| Investment undone in its cooling-off, after which the sale reopened | [`be0d81a8…`](https://stellar.expert/explorer/testnet/tx/be0d81a87797b0ca45d6dfe378f05ebdd2c054b035d679ff232cbc083b2084ce) | 2 USDC back |
| Sale declared failed, below its minimum | [`54fef7a8…`](https://stellar.expert/explorer/testnet/tx/54fef7a8d88175295bb485430d56030f3fc68cafe492829f66421bc18b849966) | No entry |
| Its buyers paid back | [`55c40bde…`](https://stellar.expert/explorer/testnet/tx/55c40bded7a7926db968c04f17fa26705f5b94620147a89da84c27cf1131a9e0) | 2 USDC back, to two buyers |
| Sale declared failed after it closed with its minimum reached | [`aa561ddc…`](https://stellar.expert/explorer/testnet/tx/aa561ddc262e30a810e9f8df7836baa05e81cd92b6cf37fd4292227de784ed11) | No entry |
| Its buyers paid back | [`42bb13d7…`](https://stellar.expert/explorer/testnet/tx/42bb13d72d34501752d487c259faae51aa80e538d6f0e9dc00065c1317df2283) | 6 USDC back, to two buyers |

The three investments were undone minutes after their purchase, inside the 24-hour window of their sales. The tokenizer's treasury sends that refund, so its `refunded` event carries the reason `owner`, the [tokenizer refund of the interface](../../stellar/docs/interface.md#57-cooling-off). Each refund names the investments it reverses, and none of those investments appears in a distribution.

The export has two more investments undone and two more failed sales, from the preview. One of each is on film, both on the sale [`CDJIJ6LF…`](https://stellar.expert/explorer/testnet/contract/CDJIJ6LFHW6F6LKFUBRUNSBYF5EGOJOZC6VSYNQ4M753ICPHC7VPVCBA):

| | |
|---|---|
| Video | [▶ An investment undone, and a sale that failed](https://youtu.be/rjoBynwA0RQ) (4:54) |
| Investment undone in its cooling-off | [`6be06b3a…`](https://stellar.expert/explorer/testnet/tx/6be06b3a06d1a307cc223a3b396748bf4d8ace3ab82e7d5f39281f7286cfc876), 1 USDC back |
| Sale declared failed | [`d2bbc9f5…`](https://stellar.expert/explorer/testnet/tx/d2bbc9f5701462d19b20b802dec5e5f7e1b356c0124aef5b203aaa1713677aca), no entry |
| Its buyer paid back | [`5d3027cc…`](https://stellar.expert/explorer/testnet/tx/5d3027cc2b6a43576ee04430ea1047fd6672a1ca62a8091f161679c743e016b3), 1 USDC back |

### How to verify

```bash
cd stellar/sdk
bun install --frozen-lockfile
bunx vitest run test/evidence.test.ts
```

[The test](../../stellar/sdk/test/evidence.test.ts) reads the export and checks that no event is recorded twice, that every commission and refund entry can be rebuilt from the events of its saved transaction with none added when they are read twice, that each payee is paid once, that in all three distributions every share follows from the raise and the split, that in the two on the preview the offices paid are the ones the investments credit, in equal parts of 3%, and that each refunded investment is paid back once, in full, and counted in no commission. The amounts can be compared with the events of each transaction on the explorer.

## Criterion 3 — met ✅

> A public demonstration and evidence export show invested value, units sold, and commission states.

### Evidence

The [export](evidence/d3/offerings.json) covers 20 offerings and 43 investments. These are the nine in which something was paid, the last four from the preview:

| Sale | Units sold | Invested (USDC) | Investments | Commission state |
|---|---|---|---|---|
| [`CCDPXYUT…`](https://stellar.expert/explorer/testnet/contract/CCDPXYUTMSTBVCV5YQMG66MGIKWYM5IALAPN3SRUAQTNO62HP7F4UP7C) | 4 of 4 | 4 | 4 delivered | Paid, five shares |
| [`CBEKMXRH…`](https://stellar.expert/explorer/testnet/contract/CBEKMXRH7X5LROLA2KSLSBF2VW2MUHEI3VVH5QW554I5LAOKBHNQ4KRF) | 3 of 4 | 3 | 1 paid, 1 refunded in cooling-off | Not paid yet |
| [`CB2B73ZR…`](https://stellar.expert/explorer/testnet/contract/CB2B73ZRHG67AGJQJTRD2K6I4L336VWEQLLIXGHXHY6KIFCB3QKJRVQ7) | 0 of 8 | 0 | 1 refunded in cooling-off, 3 by the failed sale | None: the sale failed |
| [`CAASZ7F2…`](https://stellar.expert/explorer/testnet/contract/CAASZ7F2FCKNMW2RFSIIY64TMZ6GYVGWCH5S675JC7XSHAYNYD6WFUFT) | 0 of 8 | 0 | 2 refunded by the failed sale | None: the sale failed |
| [`CB7XWA6F…`](https://stellar.expert/explorer/testnet/contract/CB7XWA6FZ4QPOWKQQKFU4LGX476L5NC4BI2AAFANNTPFXQWWHJIOUFFV) | 0 of 2 | 0 | 1 refunded in cooling-off | None: the offering was called off |
| [`CDRMGBL4…`](https://stellar.expert/explorer/testnet/contract/CDRMGBL4NJ322H66SGXEF6X32P4JEX3QGNQKITVEVLRWADSSU6I2IMXT) | 0 of 4 | 0 | 1 refunded in cooling-off, 1 by the failed sale | None: the sale failed |
| [`CBV6X3KA…`](https://stellar.expert/explorer/testnet/contract/CBV6X3KARVVGCUJZBZXEI2RU3DG5E6MZQ2HDXRXOE6N6N6CSBQC2BDBK) | 3 of 4 | 3 | 2 delivered | Paid, five shares |
| [`CDJIJ6LF…`](https://stellar.expert/explorer/testnet/contract/CDJIJ6LFHW6F6LKFUBRUNSBYF5EGOJOZC6VSYNQ4M753ICPHC7VPVCBA) | 0 of 4 | 0 | 1 refunded in cooling-off, 1 by the failed sale | None: the sale failed |
| [`CAULE2JM…`](https://stellar.expert/explorer/testnet/contract/CAULE2JM6BPVH77AD2G27GPGGFKWT3LV32AXXYVOK6PBHHQPJ6OZDNB4) | 3 of 4 | 3 | 2 delivered | Paid, five shares |

Units and invested value are net of refunds. The other 22 investments moved no money: 19 were refused, 1 expired, and 2 purchases on the preview failed before any payment, after which each buyer bought again.

The demonstrations are recorded:

| Video | What it shows |
|---|---|
| [▶ What an accredited office sees](https://youtu.be/NyqtTjJaL1Q) (2:03) | The pages of the two offices: their offerings and how much of each was sold, their clients, what each invested and the units they got, and the commissions in the office's treasury |
| [▶ Two offices paid by the sale contract](https://youtu.be/trSy-KuQ7co) (3:56) | The second run of criterion 2, from the closing of the sale to the payment |
| [▶ An investment undone, and a sale that failed](https://youtu.be/rjoBynwA0RQ) (4:54) | The reversals |

### How to verify

Compare a sale's row above with its page on the explorer and with its record in the export. The first video shows the commissions of the sales `CAULE2JM…` and `CBV6X3KA…`, the second is the sale `CAULE2JM…`, and the third is `CDJIJ6LF…`. One person owns both offices, so the first video shows that each office's pages list its own clients, and not that another person is refused.

## Criterion 4 — met ✅

> Public CI reproduces the multi-office scenario without duplicate attribution or commission entries.

### Evidence

The [SDK workflow](../../.github/workflows/sdk.yml) runs [the test](../../stellar/sdk/test/evidence.test.ts) of criterion 2 on every pull request that touches the evidence and on every push to `main`. It rebuilds each commission entry from its event, recomputes the three distributions that paid two accredited offices, each from its investments and its split, and fails if an office appears twice, a share differs or the shares do not add up to the raise. In the two on the preview it also takes the offices from the investments that credit them, and fails if another office is paid or if the two do not get 1.5% each.

### How to verify

Run the test as under criterion 2, or open the workflow's [runs on `main`](https://github.com/BWB-Labs/bwb-stellar/actions/workflows/sdk.yml?query=branch%3Amain).
