# SCF #45 · Tranche 2 · Deliverable 6 evidence

**Deliverable 6 — DeFindex Soroban Yield Engine Testnet.** This document takes each of D6's four completion criteria, as written in the [awarded submission](https://communityfund.stellar.org/submissions/rec8bhUAafIcSJUzA), and places next to it the records, transactions and tests that meet it.

Everything runs on Stellar testnet. The source release is tag [`tranche-2`](https://github.com/BWB-Labs/bwb-stellar/tree/tranche-2).

## What was delivered

A holder puts the balance of their wallet into a [DeFindex](https://docs.defindex.io) vault, where it earns, and later takes all of it back. The vault gives them shares, and the shares are worth more as the vault earns. The holder authorizes each deposit and each withdrawal. The platform submits the transaction and pays its fee. Yield is an option of the wallet, apart from the real-estate offerings.

## Which vault

Two vaults appear in the evidence, both created through DeFindex's own testnet factory and running the vault code DeFindex publishes, WASM `f345228dca59c6605789620e9ec62ff4847a0927c33dac7581a955fe746016be`.

| | The application's vault | The SDK's demonstration vault |
|---|---|---|
| Contract | [`CA6TGW4J…`](https://stellar.expert/explorer/testnet/contract/CA6TGW4JG3GOVCD4OWBVOOA4ICAYYZ6DQMUHOCDCTQBGJIW7QH4JBQN4) | [`CAMV4L46…`](https://stellar.expert/explorer/testnet/contract/CAMV4L46ANKA256OT55JWQISH63OYEY2FUO5DA3VV7U3X57HAH642WTN) |
| Test token | USDBWB | tBRL |
| Created | [`3cea755d…`](https://stellar.expert/explorer/testnet/tx/3cea755d683ec1c4e32e668d14ca30f0e69605af0540ce1579656b3da2775658), 14 December 2026, with a first deposit of 1 USDBWB | [`01e5f080…`](https://stellar.expert/explorer/testnet/tx/01e5f080a8bdb5f698aafbbc54a6e145c4a72635c84fa8d4ea1709a1313aaae0), 8 December 2026, with a first deposit of 1 tBRL |
| Used by | Holders, in the application | The SDK's [`yield-demo`](../../stellar/sdk/scripts/yield-demo.ts) |
| In the [deployment manifest](../../stellar/deployments/testnet.json) | No | Yes, as `defindex-vault` |

**Who manages them.** Both are test vaults. BWB created them and its deployer account holds their management roles, so that the whole cycle could be tested. In production the plan is to use a vault that BWB does not manage, and the application's terms are written for that case.

Both tokens are test tokens issued by BWB. The yield is a test too: each vault holds DeFindex's `fixed_apr` strategy, set to 14.40% a year and paid from tokens BWB put in it ([`e795b3c9…`](https://stellar.expert/explorer/testnet/tx/e795b3c997f959b463adfe6ee0edf2b0e5ea06b28960159a242be0c8fa25fd23) for the application's vault). It shows that the accounting works and says nothing about a market rate.

## Criterion 1 — met ✅

> Published vault address and testnet transaction links demonstrate user-authorized deposits and withdrawals.

### Evidence

**The application's vault**, one holder, a test account of the team. Times are UTC. On 14 and 15 December, before these, another test account made five deposits and five withdrawals while the application was being tested. They are on the vault's page on the explorer and not in the export.

| Operation | Time | Transaction | Its fee-bump, the hash in the export | USDBWB | Shares |
|---|---|---|---|---|---|
| Deposit | 16 December, 02:05 | [`da34ccc5…`](https://stellar.expert/explorer/testnet/tx/da34ccc5fdff37ad24d53ad77b6dd2fed8b168b8401faf37619cad09cece7362) | [`acbadfce…`](https://stellar.expert/explorer/testnet/tx/acbadfce103c09042a7ba9efbef56395b90e27839422627a59dc2f5190debe53) | 1,000.0000000 | 999.4942559 |
| Withdrawal | 22 December, 22:05 | [`fec89170…`](https://stellar.expert/explorer/testnet/tx/fec891707955be8a334b58e13df02d4710931e123988c4005b60d248cd5fc994) | [`4f0e8828…`](https://stellar.expert/explorer/testnet/tx/4f0e88280c0c75ff7938f6b82c49aff56a461bb3cee001dd712e7a84b498bfac) | 1,002.6960580 | 999.4942559 |
| Deposit | 22 December, 22:13 | [`da6aec12…`](https://stellar.expert/explorer/testnet/tx/da6aec12da45bff60fe05f6caf3329d65e1c31f720b926f466c74df78d5db297) | [`57ff2c2d…`](https://stellar.expert/explorer/testnet/tx/57ff2c2d647a9fc17ed6a898a0399fe5410eb41e052a17249d4ff22c5c9a6133) | 1,002.6960580 | 999.4941783 |
| Withdrawal | 22 December, 22:59 | [`660a1c11…`](https://stellar.expert/explorer/testnet/tx/660a1c11963442780e8ec801ee47cc4dfe53e6826080465cd7d1a48dd37699ef) | [`a60229d9…`](https://stellar.expert/explorer/testnet/tx/a60229d9005a68ec22b1a0c24d5d653138a3a54a07b690fd1ef4107e81680253) | 1,002.7087425 | 999.4941783 |
| Deposit | 22 December, 23:00 | [`a59e40fa…`](https://stellar.expert/explorer/testnet/tx/a59e40fad28e34d0d4ec4be36d4a1775ad46a937de60e503b447280338d380ef) | [`dbe49003…`](https://stellar.expert/explorer/testnet/tx/dbe49003e739f9eadab01536ecb6cd0aecfce1ffc384492f182d1a8617e70f6d) | 1,002.7087425 | 999.4941693 |
| Withdrawal | 23 December, 11:39 | [`4482a346…`](https://stellar.expert/explorer/testnet/tx/4482a346253361216200a59de5c3527713454d64012767eee9a2f68d9656f62c) | [`848102e0…`](https://stellar.expert/explorer/testnet/tx/848102e09ce01c699dcb648c6eb0bda812cc61944c8124091b235f60f9239d8b) | 1,002.9086811 | 999.4941693 |
| Deposit | 23 December, 11:41 | [`5a6ef208…`](https://stellar.expert/explorer/testnet/tx/5a6ef208910c57aca9bd8932f9ec640856da41348b3e31f586224fedd9399d14) | [`c88dc329…`](https://stellar.expert/explorer/testnet/tx/c88dc329088c6fd57324a45d7f7ba99564b6d3f938988032cf77495fac1fb5b6) | 1,002.9086811 | 999.4941093 |

**The SDK's demonstration vault**, 8 December 2026: a deposit of 100 tBRL ([`c3217674…`](https://stellar.expert/explorer/testnet/tx/c3217674f35de22d172b95620c04353fb86b5731aca605c2576e9b08a41e7bae)) and a withdrawal of 100.0000165 tBRL ([`aed2578e…`](https://stellar.expert/explorer/testnet/tx/aed2578e1a2fb0530b2b344a50e515cdbc0b38b181568297c377aefa652f7ca9)). Its export names them by their fee-bumps, [`f7fe8c56…`](https://stellar.expert/explorer/testnet/tx/f7fe8c5651744d826a6af0b8f0f2abcbd5f2bddecbee641ab058dc2d7364054a) and [`50eb70f6…`](https://stellar.expert/explorer/testnet/tx/50eb70f6d4c6ef2e6774a5b90e3ee074d0911eb6b0bc83e18e6c10e62102ef4d).

In all nine, the transaction carries one authorization entry. It is signed by the holder's account and covers that exact call: the vault, the operation and the amounts. The accounts that send the transaction and pay its fee are others.

### How to verify

Open a transaction and look at its contract call. The authorization names the holder's account, and the source and fee accounts are different ones.

## Criterion 2 — met ✅

> A reproducible public export reconciles vault shares, underlying value, deposits, withdrawals, and income snapshots.

### Evidence

[`evidence/d6/vault.csv`](evidence/d6/vault.csv) is the application's vault from 16 December 2026, 02:05 UTC, to 23 December 2026, 11:56 UTC. It has one row for each deposit and withdrawal, with the vault's shares and value before and after it, the share price and the income since the row before. The last row is a snapshot of the vault. The [SDK's documentation](../../stellar/sdk/README.md#reconciliation-export) explains the columns.

| | Shares | USDBWB |
|---|---|---|
| Opening | 1.0000000 | 1.0005060 |
| Deposits, four | + 3,997.9767128 | + 4,008.3134816 |
| Withdrawals, three | − 2,998.4826035 | − 3,008.3134816 |
| Income | | + 2.9115914 |
| **Snapshot** | **1,000.4941093** | **1,003.9120974** |

- **Opening.** The vault started with the deposit of 1 USDBWB made at its creation, which had earned 0.0005060 by then.
- **Income.** The strategy adds what it earned to the vault only when it is harvested, so the income shows in the row after a harvest. It is zero where no harvest came between two rows, the snapshot among them.
- **Fees.** The vault answers two fees, 0 and 2,000 basis points, read at ledger 6392214 on 23 December 2026. The first is the vault's fee on the yield. The second is DeFindex's part of that fee: its vault [sets aside the gains times the vault's fee](https://github.com/defindex-io/stellar-contracts/blob/c1c231795286aead31c88b7b97026bce06803283/vault/src/report.rs#L51-L62) and [splits what was set aside](https://github.com/defindex-io/stellar-contracts/blob/c1c231795286aead31c88b7b97026bce06803283/vault/src/report.rs#L189-L223) with DeFindex. With a vault fee of 0 nothing is set aside, and the holder pays nothing. The income of the export agrees: 2.6987555 USDBWB between the first deposit and the first withdrawal, which is what 14.40% a year gives on the vault's balance for that time, with nothing taken out.
- **Redacted.** The holder appears as `holder 1`. The numbers belong to this file and do not match those of the D3 and D5 exports.

The demonstration vault has an [earlier export](../../stellar/deployments/evidence/x2-testnet-export.csv), of 8 December 2026, from its first deposit on.

### How to verify

```bash
cd stellar/sdk
bun install --frozen-lockfile
bunx vitest run test/evidence.test.ts
```

[The test](../../stellar/sdk/test/evidence.test.ts) reads the committed file. It checks that no operation is missing between two rows, that the shares minted and the amounts paid follow from the vault's totals, that each withdrawal takes every share the holder had, and that the opening totals, the deposits, the withdrawals and the income add up to the snapshot.

The [exporter](../../stellar/sdk/scripts/yield-export.ts) only reads the chain and needs no key:

```bash
bun run yield-export --start-ledger 6390000 --redact --vault CA6TGW4JG3GOVCD4OWBVOOA4ICAYYZ6DQMUHOCDCTQBGJIW7QH4JBQN4
```

Stellar's public RPC serves events for about seven days. So the file joins two exports, both of 23 December 2026. The first, at 00:14 UTC, still reached the deposit of 16 December. The second, at 11:56 UTC, no longer did, and added the last two operations and the snapshot. The four operations in both are the same, and the income of the first withdrawal comes from the first export.

This command returns the six operations of 22 and 23 December until about 29 December 2026. After that the committed files are the record, as they already are for the demonstration vault, and each row can still be compared with its transaction.

## Criterion 3 — met ✅

> A public application demonstration displays strategy terms, fees, liquidity constraints, performance, and risks separately from real-estate assets.

### Evidence

The offerings page lists real estate only. Yield opens from the wallet, in a window of its own:

| | What the window shows |
|---|---|
| Strategy terms | That the balance goes to a DeFindex vault on Stellar, and that BWB gives access to it, does not manage its strategy and guarantees no result, as planned for production. The test vault is managed by BWB, as said [above](#which-vault). The holder accepts the terms before the first deposit |
| Fees | That a vault may charge a fee on the yield, which would then appear in the window. This vault charges none, so no fee appears |
| Liquidity | That everything can be withdrawn at any time, and that a withdrawal depends on the vault's liquidity and on the network |
| Performance | The vault's current rate, marked as one that may change, a 30-day estimate, and the yield earned so far |
| Risks | That the amount can go down, including through failures of the contracts, the strategies or the network, and that no deposit insurance covers it |

The window shows the test token as dollars and names it in a note.

| | |
|---|---|
| Video | [▶ Earning yield on dollars](https://youtu.be/bEMlASaHvWw) (4:07) |

The video starts in the wallet, where the amount earning is under the dollars and the real-estate units have a box of their own. It goes on to the position, a withdrawal of everything, the terms, a new deposit and the receipts, and ends at the two transactions and the vault's contract on the explorer. They are the last two operations of the application's vault under criterion 1. The offerings page is not in the video.

### How to verify

The operations in the video are on the explorer, under criterion 1.

## Criterion 4 — met ✅

> Public CI covers authorization, share conversion, stale data, paused vaults, withdrawals, failures, and reconciliation.

### Evidence

The yield module is part of [`@bwb-labs/sdk`](../../stellar/sdk), which the platform runs. Its tests run in the [SDK workflow](../../.github/workflows/sdk.yml) ([run on `main`](https://github.com/BWB-Labs/bwb-stellar/actions/runs/50932845710)). The [contracts workflow](../../.github/workflows/contracts.yml) runs the same flow on DeFindex's own vault code ([run on `main`](https://github.com/BWB-Labs/bwb-stellar/actions/runs/50880777968); the flow has not changed since).

| Scenario | Tests | What they show |
|---|---|---|
| Authorization | [`yield.test.ts`](../../stellar/sdk/test/stellar/yield.test.ts): `deposit`, `withdraw`, `authorize`; [`flow.rs`](../../stellar/defindex/tests/flow.rs) | The holder signs one entry for one call. An entry that pays someone else, moves another token or amount, or needs another signer is refused, and so is another key's signature or an expired entry |
| Share conversion | [`yield.test.ts`](../../stellar/sdk/test/stellar/yield.test.ts): `read`, `position`; [`flow.rs`](../../stellar/defindex/tests/flow.rs) | The share price is rounded down, a position is worth what the vault says, and the shares are worth more after a harvest |
| Stale data | [`yield.test.ts`](../../stellar/sdk/test/stellar/yield.test.ts): `annualYield`, `read`, `position` | A yearly rate from a reading more than 48 hours old, or with no valid time, is refused. A reading never claims to be newer than it is |
| Paused vaults | [`yield.test.ts`](../../stellar/sdk/test/stellar/yield.test.ts): `read`, `deposit`, `withdraw`; [`flow.rs`](../../stellar/defindex/tests/flow.rs) | DeFindex pauses strategies, not vaults. The pause is reported, a deposit made then stays idle in the vault, and everything can be withdrawn |
| Withdrawals | [`yield.test.ts`](../../stellar/sdk/test/stellar/yield.test.ts): `withdraw`; [`flow.rs`](../../stellar/defindex/tests/flow.rs) | Every share is taken out, for at least 99.5% of what the simulation pays, and a holder with no shares is refused |
| Failures | [`yield.test.ts`](../../stellar/sdk/test/stellar/yield.test.ts): `deposit`, `withdraw`, `receipt` | A short balance, a frozen balance, a missing trustline, a refusal by the vault, a network that does not answer and a transaction that cannot be read each have their own answer |
| Reconciliation | [`yield-export.test.ts`](../../stellar/sdk/test/stellar/yield-export.test.ts) | The export adds up to the vault's snapshot, and a missing event is reported |

The reconciliation tests cover the exporter, a public tool the platform does not run. The test of the committed export, under criterion 2, runs in the same workflow ([runs on `main`](https://github.com/BWB-Labs/bwb-stellar/actions/workflows/sdk.yml?query=branch%3Amain)).

Two rules belong to the application, whose code is not public, so no public test covers them: it takes no new deposit while a strategy is paused, and it shows the last recorded rate with its date when it has no fresh one.

### How to verify

```bash
cd stellar/sdk
bun install --frozen-lockfile
bunx vitest run test/stellar/yield.test.ts test/stellar/yield-export.test.ts
```
