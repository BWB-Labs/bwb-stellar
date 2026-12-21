# BWB on Stellar

Soroban contracts and Stellar integration code for BWB Digital Assets. The
Base (EVM) contracts live next to this folder, in [`base/`](../base/README.md);
the application and its Convex backend live in a private repository.

**Status:** nothing is deployed to mainnet. No external audit has been
performed yet.

## Layout

| Path | What | Owner |
|---|---|---|
| `contracts/` | Soroban contracts, one crate each (see table below) | contracts |
| `scripts/` | `deploy.sh`: build, upload, deploy, record; `deploy-factories.sh`: the factories' one-time setup per network | contracts |
| `deployments/` | Per-network manifests with contract IDs and WASM hashes | contracts |
| `docs/` | Backend ↔ contracts interface document and one doc per contract | contracts |
| `sdk/` | `@bwb-labs/sdk`: wallet provisioning, sponsored reserves, channel-sourced and fee-bumped envelopes, treasury multisigs, offering deployment ([docs](sdk/README.md)) | BWB team |
| `audit/` | Placeholder for audit reports | BWB team |
| `indexer/` | Contract event pipeline: render script, rendered YAML per network, deploy guide ([docs](indexer/README.md)) | BWB team |

`indexer/` holds the Goldsky pipeline that delivers the contracts' events to the backend, and its operating guide ([docs](indexer/README.md)).

### Contracts

The contracts port BWB's Base (EVM) contracts to Soroban with the same
semantics, built on [OpenZeppelin Stellar Contracts](https://github.com/OpenZeppelin/stellar-contracts) 0.7.2.

| Crate | Base counterpart | Role | Tranche |
|---|---|---|---|
| `offer-token` | `OfferERC20` | Investor position in one offering; transfer whitelist, pause, admin transfer, metadata ([docs](docs/offer-token.md)) | 1 |
| `offer-allowlist` | `OfferSaleAllowlist` | Who may invest and up to how much, per UTC month; one global instance ([docs](docs/offer-allowlist.md)) | 1 |
| `offer-sale` | `OfferTokenSale` | Escrow and lifecycle: reserve, close, finalize, cancel, cooling-off, refund, release ([docs](docs/offer-sale.md)) | 1 |
| `offer-distributor` | `TokenDistributor` | A list of recipients paid in one call from the owner's account; an id is paid at most once ([docs](docs/offer-distributor.md)) | 2 |
| `offer-holdings-distributor` | `TokenDistributorByHoldings` | An offering's returns, deposited by the issuer and claimed per holder by quota balance ([docs](docs/offer-holdings-distributor.md)) | 2 |
| `factory-core` | none | Library: the owner, the deployers, the WASM hashes and the `Factory` trait every factory shares ([docs](docs/offer-factory.md#roles)) | 2 |
| `offer-factory` | `OfferTokenFactory`, `OfferTokenSaleFactory` | Creates an offering's token and sale contract in one call, wired and Active; one global instance ([docs](docs/offer-factory.md)) | 2 |
| `offer-distributor-factory` | `TokenDistributorFactory` | Creates an offering's `offer-distributor`; one global instance ([docs](docs/offer-distributor-factory.md)) | 2 |
| `offer-holdings-distributor-factory` | `TokenDistributorByHoldingsFactory` | Creates an offering's `offer-holdings-distributor`; one global instance ([docs](docs/offer-holdings-distributor-factory.md)) | 2 |
| `integration-tests` | none | Test-only: the offering's whole flow in one test environment, from the factories through the sale to both distributors, on success, on cancellation and below the minimum | 2 |

`offer-token-upgrade-fixture`, `offer-allowlist-upgrade-fixture`, `offer-sale-upgrade-fixture`,
`offer-distributor-upgrade-fixture`, `offer-holdings-distributor-upgrade-fixture`, `offer-factory-upgrade-fixture`,
`offer-distributor-factory-upgrade-fixture` and `offer-holdings-distributor-factory-upgrade-fixture` (each under its crate's `upgrade-fixture/`) are test-only second versions of the contracts, used by their upgrade tests. They are never deployed.

`defindex/` holds no contract of ours: it is a test-only crate that runs the X2 yield flow (deposit, yield, withdraw all, deposit into a paused strategy) on DeFindex's own vault and factory binaries, fetched from testnet into its `wasm/` folder (provenance in its `src/lib.rs`). It is never deployed.

### Testnet

From [`deployments/testnet.json`](deployments/testnet.json). The allowlist and the three factories are global; each offering has a token and a sale contract, and `t1-demo-4` also has a distributor and a holdings distributor. `l8-demo-1` and `l8-demo-2` were created through the factories on 2026-12-04, each with a token, a sale contract and both distributors; their addresses, salts and creation transactions are in the manifest. `t1-demo-4` and `t1-demo-5` are the demonstration's offerings; `l2-demo-3` is L2's, whose sale address was never deployed. The allowlist and the four contracts of `t1-demo-4` and `t1-demo-5` were deployed fresh on 2026-10-27 from commit `e888a22`; on 2026-10-28 both sale contracts were upgraded in place to the WASM of the branch head, so `stellar contract build` of the head gives every hash below. The two sales still report `schema_version` 2: the constructor stored it under the earlier build, and the head's constant is 1; nothing else differs.

| Contract | Contract ID | WASM hash | Deploy |
|---|---|---|---|
| `offer-allowlist` 0.6.0 | [`CAVI4RROECISQXR4BR3O2BYH6NJFE7WI6NU6UTTHZKX3VCR6J6PWEDRQ`](https://stellar.expert/explorer/testnet/contract/CAVI4RROECISQXR4BR3O2BYH6NJFE7WI6NU6UTTHZKX3VCR6J6PWEDRQ) | `577b1c184ec72a065d1a7e5dcc462de0343ac63af49de8c758fdb0d77f7e5597` | [`826dd754…`](https://stellar.expert/explorer/testnet/tx/826dd75483610ff9a91c4fb488447b1c69fe0cd5cbcd8ecccf885d8d3603b517) |
| `offer-token` t1-demo-4 (0.2.0) | [`CACNDXN74YKAIIGATVUZCSZHAKKWA5MARPX7FV4IEIDPGYIN6XLSZZWT`](https://stellar.expert/explorer/testnet/contract/CACNDXN74YKAIIGATVUZCSZHAKKWA5MARPX7FV4IEIDPGYIN6XLSZZWT) | `a209117501d643638a1b434b38a5d8bb203394bdb98daa8678e82b6e231cadd0` | [`a9f4dd7c…`](https://stellar.expert/explorer/testnet/tx/a9f4dd7cc2882ccb4ac0d82e50232cc5a653cc534eae7803fcd6513ad1eece2a) |
| `offer-sale` t1-demo-4 (0.2.0) | [`CAYQ6SOR3AL4XOTFMBEUATJ56X2KLSTUUJVXKXXYYHJWCKJIEJNDQJUT`](https://stellar.expert/explorer/testnet/contract/CAYQ6SOR3AL4XOTFMBEUATJ56X2KLSTUUJVXKXXYYHJWCKJIEJNDQJUT) | `49edfc275630882ce01e9a190a84f0f833ad3e48183ddd17ea2487463b0af6bd` (upgraded in place from `7a6d8026…`, [tx](https://stellar.expert/explorer/testnet/tx/779a16b639b7dfbfb7c360ba8477bdcd3d4b1e512f6964d615e8920ef50fede1)) | [`a9855097…`](https://stellar.expert/explorer/testnet/tx/a985509755d5127c6256d38e38c2ae83e2d1e750ad9c0f97989efe2d56522631) |
| `offer-distributor` t1-demo-4 (0.2.0) | [`CC73QGCTWB2XFWHNFKENYMT7ML6BI2NIZTZF2SN32EC24FRU4QWQZKXE`](https://stellar.expert/explorer/testnet/contract/CC73QGCTWB2XFWHNFKENYMT7ML6BI2NIZTZF2SN32EC24FRU4QWQZKXE) | `c61da4d91e3ba7d272f150ef10d4eb281c0f47ec72a345fc350b85e46aca7e84` | [`3c3b73b0…`](https://stellar.expert/explorer/testnet/tx/3c3b73b0a955306e599bb38cb3117075352d6b7782cbcb0c2517b125812b601d), upgraded in place by [`a1a171a4…`](https://stellar.expert/explorer/testnet/tx/a1a171a4d9d83630edc306956d42842b7f087e4efbe27dfcf6cf2b592f01ca41) |
| `offer-holdings-distributor` t1-demo-4 (0.2.0) | [`CCJ5MOSXNJUXANFVQS7JKYC7UCMNUDLZ7EOAPXKOU2CXQGDZV365EYGG`](https://stellar.expert/explorer/testnet/contract/CCJ5MOSXNJUXANFVQS7JKYC7UCMNUDLZ7EOAPXKOU2CXQGDZV365EYGG) | `df93ec9f7ea7b08ed57aff5bc430affc9b77100afb13d32911d9a086f7073d18` | [`86be887f…`](https://stellar.expert/explorer/testnet/tx/86be887f9ac12cd218f9d0c09aadbc237c571ea80a19bde154809fd8a27cf109), upgraded in place by [`65e15934…`](https://stellar.expert/explorer/testnet/tx/65e15934ca37cd52e219a2e8b5019c2c0febae794e0e06dc35b3f7cbcfba031c) |
| `offer-token` t1-demo-5 (0.2.0) | [`CDSY2PJZUBY5EQCYEP2QGZE7GP3NF3IUFRQ2A7CTJLZQHN2Y7F343653`](https://stellar.expert/explorer/testnet/contract/CDSY2PJZUBY5EQCYEP2QGZE7GP3NF3IUFRQ2A7CTJLZQHN2Y7F343653) | `a209117501d643638a1b434b38a5d8bb203394bdb98daa8678e82b6e231cadd0` | [`80fccdd7…`](https://stellar.expert/explorer/testnet/tx/80fccdd77e86435110c654ce909b0613f37151f424c5bbe894472b0c160e2a32) |
| `offer-sale` t1-demo-5 (0.2.0) | [`CAGFA4RWRBBATYCJQAE5O5GECPTOKMLDVHM4R5BR454JN6UOCIKYDFER`](https://stellar.expert/explorer/testnet/contract/CAGFA4RWRBBATYCJQAE5O5GECPTOKMLDVHM4R5BR454JN6UOCIKYDFER) | `49edfc275630882ce01e9a190a84f0f833ad3e48183ddd17ea2487463b0af6bd` (upgraded in place from `7a6d8026…`, [tx](https://stellar.expert/explorer/testnet/tx/65e74d917e0c2f7033e3289a7d19ee9aad79391e8cd461f8cb69b70f21cd9ade)) | [`4ea3f9a8…`](https://stellar.expert/explorer/testnet/tx/4ea3f9a8e90919308d15d6b63eea91eec0168a7d0abc5081e3244bdda659b1a1) |
| `offer-factory` 0.1.0 | [`CATUZ53TYYB7GWEDL2ZYDVGUJKXFW6UUATPFLQJTGV5G7F2DOVZRBFEE`](https://stellar.expert/explorer/testnet/contract/CATUZ53TYYB7GWEDL2ZYDVGUJKXFW6UUATPFLQJTGV5G7F2DOVZRBFEE) | `12aa587212bbb3fffdf2b7842c984f896a52dfb1db11a075e5f40e56d2d31f64` (upgraded in place from `6fe76199…`, [tx](https://stellar.expert/explorer/testnet/tx/2ae8a65c6ca6b1a5565a56fd1ec95f93fad8b79b80e6a24ddf7edae289abd78e)) | [`be5f9001…`](https://stellar.expert/explorer/testnet/tx/be5f900129a7334d5720d881e54d13ceb94ee0fa8053ca64f59e58386bff76f8) |
| `offer-distributor-factory` 0.1.0 | [`CAL5KHJIOAGD6PNJZFC5YO7LNGG3EOFNMEYKBF7UXHTM5ZLT4W67DMWZ`](https://stellar.expert/explorer/testnet/contract/CAL5KHJIOAGD6PNJZFC5YO7LNGG3EOFNMEYKBF7UXHTM5ZLT4W67DMWZ) | `0431552e4ac9beea12445e051ed38db59fb7a1e7b522b5a8c80500a6c2775529` (upgraded in place from `3970085a…`, [tx](https://stellar.expert/explorer/testnet/tx/e514005b267436825168f93cc8e848d68cb5cfa22b4b16cf9e7cf7e23941ac8e)) | [`0358fdff…`](https://stellar.expert/explorer/testnet/tx/0358fdff3efed29ecfc8d26bea14bf79ebb891afdfe568b089e6673168183862) |
| `offer-holdings-distributor-factory` 0.1.0 | [`CARVXX3KDBHYQ6SDMCXYUVVK3CYT4HL4G32UZOH5LIJEKNCKFTCWGRJJ`](https://stellar.expert/explorer/testnet/contract/CARVXX3KDBHYQ6SDMCXYUVVK3CYT4HL4G32UZOH5LIJEKNCKFTCWGRJJ) | `fdb4c01bf4ed7addf2192959ddc44ab0ca27dfd33069cb7bd71f7b4a07bf36c1` (upgraded in place from `d53fa4f7…`, [tx](https://stellar.expert/explorer/testnet/tx/255dfb248b05cd4b3f72fc72116f8525699b859b17a36ad70a94cdc9c8475fc6)) | [`e1f6caf9…`](https://stellar.expert/explorer/testnet/tx/e1f6caf9ed6907dfd9cef63d0e056edd9b56afef1e1d10819a06cd8157524413) |
| demo USDC (payment asset) | [`CCW4PRV5CXNVX3NBPXL5GJ4AEGRNCGQAE3TYBXXK3E6E3HPR3DTXNJGY`](https://stellar.expert/explorer/testnet/contract/CCW4PRV5CXNVX3NBPXL5GJ4AEGRNCGQAE3TYBXXK3E6E3HPR3DTXNJGY) | a Stellar Asset Contract for `USDC:GDGBRCFA…`, issued by the `bwb-testnet-usdc` identity; not Circle's | — |
| `offer-token` l2-demo-3 (0.1.0) | [`CBX74ZZUBLYPBNMND7DWTU74I4QWUIQEJZNH2XJVBX3THZ2KDRRFMESM`](https://stellar.expert/explorer/testnet/contract/CBX74ZZUBLYPBNMND7DWTU74I4QWUIQEJZNH2XJVBX3THZ2KDRRFMESM) | `40bf9cc67d2cf9e0d2b3c238f8e5b0f3ed3dfb016998453d4ddfc0069037f385` | [`4a9856e2…`](https://stellar.expert/explorer/testnet/tx/4a9856e2587fe1cfade5a83f359a85260d70abbecb95507e5c8cae79c4888a6f) |

Each token's whole supply is minted to its sale contract's precomputed address. The allowlist's admin is the `bwb-testnet-platform` identity and its only allocator is the deployer hot key; each sale contract is granted `sale` at its own deploy, signed by the allocator. The sale contracts' owner is the `bwb-testnet-treasury` identity, their pauser and upgrader the platform. The three factories' owner and stored platform address are the `bwb-testnet-platform` identity, and their only deployer is the hot key; the Offer factory is the allowlist's second allocator, granted by the admin, and grants `sale` to each sale contract it creates. The factories deploy the token at `a2091175…`, the sale at `49edfc27…`, the holdings distributor at `df93ec9f…` and the distributor at `8d523b04…`. Earlier allowlist instances are superseded and unused: `CASHJ3GS…WQKZYT6A` (0.6.0, the first `t1` run's; investor A had used its October room there), `CAWQW2XW…IIX3THF` (0.5.0, the first L4 run's, upgraded in place from `c60cbd64…`), `CBQLP3DC…TQQHJ26` (0.3.0, the receipt book still named `Receipts`), `CDMGBEK5…TJTH7JSD` (0.2.0, where `restore` still required the `sale` role), `CBQCDFMM…656AT6LX` (receipts numbered per sale contract, which made concurrent purchases conflict), `CAWUBAUY…ESWRBKF` (restore by period and amount, before per-purchase receipts) and `CBTU5S5V…KC42XU` (the single-role code before the audit).

Superseded offerings, kept in the manifest: `t1-demo-1` and `t1-demo-3`, the first `t1` run on 2026-10-26, with sale contracts from `a0a9dd8` (`offer-sale` 0.1.0, the accounting still stored as `Totals`, so they cannot be upgraded to 0.2.0); `t1-demo-1` stays in Closing, its stage 2 never run. `l4-demo-1` and `l4-demo-2`, the first L4 run on 2026-10-22, with the 0.5.0 allowlist and sale contracts from before the audit rounds (`7367f872…`); `l4-demo-1` stays in Closing, its stage 2 never run. The offering id `t1-demo-2` is taken on testnet by an L2-era token (`CAWMEO3F…O4TSENQT`, older code), so the failure path runs on `t1-demo-3`; the sale contract deployed at `t1-demo-2`'s address (`CA23WY2X…FP2AWSAL`) points at that token, was never activated and is unused. Neither is in the manifest.

### L4 demonstration

`scripts/demo-offer-sale.sh` runs the grant's demonstration on the two offerings above, each step a transaction with its explorer link; rejected calls are submitted anyway, so each rejection is a failed transaction on the ledger with its error code. Stage 1 ran on 2026-10-27 (steps 1–15 on `t1-demo-4`, the success path up to the close; 16–22 on `t1-demo-5`, the failure path); the demo USDC issuer first topped the investors up ([`28fc5e8b…`](https://stellar.expert/explorer/testnet/tx/28fc5e8b99dd9c64415b907b9771d13939acd47b3830a79cd1f8f0a605afe604), [`ec444bf5…`](https://stellar.expert/explorer/testnet/tx/ec444bf5238b470a8fe6b4d2ca8f292e96c1a3bc1de72d7420646ec1b4bee74f)). Stage 1 ran on the sale contracts' first WASM, `7a6d8026…`; on 2026-10-28, before stage 2, both sale contracts were upgraded in place to the branch head's `49edfc27…` with their storage kept ([`779a16b6…`](https://stellar.expert/explorer/testnet/tx/779a16b639b7dfbfb7c360ba8477bdcd3d4b1e512f6964d615e8920ef50fede1) for `t1-demo-4`, [`65e74d91…`](https://stellar.expert/explorer/testnet/tx/65e74d917e0c2f7033e3289a7d19ee9aad79391e8cd461f8cb69b70f21cd9ade) for `t1-demo-5`). Stage 2 (`STAGE=2`, steps 23–26 on `t1-demo-4`: finalize with the burn of the 200 unsold tokens, release, a refused late cooling-off and the payout) ran on 2026-10-29, after `t1-demo-4`'s last cooling-off window ran out on 2026-10-28 21:05:06 UTC (`finalizable_at` 1793221506, also on the `closed` event). The offering ended Successful: 800 of 1,000 tokens sold for 8,000 USDC, 200 burned, 800 released to the two investors, and the 8,000 USDC paid out in two legs, 7,000 to the treasury and 1,000 to investor B. One stray transaction sits between steps 24 and 25: [`f80ed1ca…`](https://stellar.expert/explorer/testnet/tx/f80ed1ca92e5058a01881866f58b743a382f28694ac7097194706f1b19d162c1) is a first attempt at step 25 that failed with a footprint trap (`trying to access contract code outside of the footprint`) because the manifest on `main` still named the pre-upgrade WASM `7a6d8026…`, which the helper put in the footprint; it is not the 6225 evidence. The step was rerun once the manifest carried `49edfc27…`.

| Step | What | Transaction |
|---|---|---|
| 1 | The allocator grants the sale contract the allowlist's sale role | [`8b54be8d…`](https://stellar.expert/explorer/testnet/tx/8b54be8d10afd9a815ef0dcf979c6c2c9e05d6efe1a0810c4e5805084fe92fa8) |
| 2 | Anyone activates: the sale holds the whole supply and the role | [`9bc461f8…`](https://stellar.expert/explorer/testnet/tx/9bc461f8d2b043eaa4d942e6f54f2130a966d7957999b88769be12f80af9144c) |
| 3 | The allocator allows investor A up to 3,000 USDC this month | [`9e9c86c0…`](https://stellar.expert/explorer/testnet/tx/9e9c86c006aaccaa0ed55031b6a489cc9fa74978b5d8c6d705e5c1e15e074bb8) |
| 4 | Eligibility rejection: investor B, not on the allowlist, buys 10 tokens (6100 InvestorNotEnabled) | [`bb98c609…`](https://stellar.expert/explorer/testnet/tx/bb98c60984c32ada9b0fb770579bbffbf31102d51305df9d3e2ef468f44b96a6) |
| 5 | Allocation rejection: investor A buys 400 tokens, 4,000 USDC over a 3,000 cap (6101 AllocationExceeded) | [`da1ac6bf…`](https://stellar.expert/explorer/testnet/tx/da1ac6bf4aa09f9e2d1b657878ae119771c1892c1c8143e884d5420dafd3ec97) |
| 6 | Purchase: investor A buys 50 tokens for 500 USDC | [`490380f8…`](https://stellar.expert/explorer/testnet/tx/490380f877d4d7250b0819cded99fd51c2ab1aab8a578fa0f74f11f4c41b2f62) |
| 7 | The platform pauses the sale | [`47d1debb…`](https://stellar.expert/explorer/testnet/tx/47d1debb3855e60e43915ef0bf49929d41a3d98c3e69a7c76ef40ae18bd56513) |
| 8 | Purchase while paused: rejected (1000 EnforcedPause) | [`e5ca35a6…`](https://stellar.expert/explorer/testnet/tx/e5ca35a6225c7795f1ef2360046548730293f7b689c55662b0d12cf2225f9d3a) |
| 9 | The platform tries to unpause: rejected, only the owner unpauses (6222 NotOwner) | [`58ff8d0a…`](https://stellar.expert/explorer/testnet/tx/58ff8d0a4b254bb963d2d73f66aa195cd6dad29bc5399fe0212ec2525c05416f) |
| 10 | The owner unpauses | [`813e200b…`](https://stellar.expert/explorer/testnet/tx/813e200b690a169db6c3dee43b3deba7edb32db810305ed1134b6708b8c2c5e2) |
| 11 | Cooling-off: investor A undoes the purchase and gets the 500 USDC back; the allowlist room returns | [`8833a61e…`](https://stellar.expert/explorer/testnet/tx/8833a61e85e46b46cf1d6eecd96735184b0b24427e863c40605b2e94f03f37e7) |
| 12 | Purchases: investor A buys 300 tokens; the allocator allows investor B, who buys 500 | [`4ad53f5c…`](https://stellar.expert/explorer/testnet/tx/4ad53f5c3438a13a08ff0bb7ffa22227f11295b40995e983e0a847ea993a70ad), [`8b8e2cf0…`](https://stellar.expert/explorer/testnet/tx/8b8e2cf0dd679372f48c5d2a554bd1bcba65e6d258d5d9d7983c7100ae4d48de), [`51cb1e7a…`](https://stellar.expert/explorer/testnet/tx/51cb1e7a2cddfbc30ae9de361d945a996ad8cc8be000ff24fe7fdc699a5fbb2a) |
| 13 | The owner closes buying, reopens, and closes again | [`ab9e107a…`](https://stellar.expert/explorer/testnet/tx/ab9e107adf1ef46c427ee31bfc3c6980066af660930149d96be31f5959eab472), [`8bd3c43a…`](https://stellar.expert/explorer/testnet/tx/8bd3c43a7a6c5484e63127e72b82f851947e7a48d752feeb83524fab3aee6d18), [`199a5121…`](https://stellar.expert/explorer/testnet/tx/199a5121db9c77df0c92fc5d2e12085e81ccd464695dbd02fe38647ee33d00a8) |
| 14 | Purchase after close: rejected (6201 NotActive) | [`6a5aa429…`](https://stellar.expert/explorer/testnet/tx/6a5aa42956df549438875a0f11812eeef94ff0d30e10c6d7031cb2f9c7661909) |
| 15 | Finalize before the windows run out: rejected (6214 CoolingOffOpen) | [`d10854ca…`](https://stellar.expert/explorer/testnet/tx/d10854caec35581776c0134a380d65522b8a9dd975bf7fe8ff6c11b09d4ad8e3) |
| 16 | The allocator grants the sale contract the allowlist's sale role | [`835bd395…`](https://stellar.expert/explorer/testnet/tx/835bd3956b5254ae820aa0cbaad4b1e8ac41f60a5f236fb5a6cad1d639ad4a53) |
| 17 | Anyone activates: the sale holds the whole supply and the role | [`32b2c3b2…`](https://stellar.expert/explorer/testnet/tx/32b2c3b2923ad90ee00bcae8daa9f3333cef9a70544ac81737c1a2bf9c61a299) |
| 18 | The allocator raises investor A's cap to 4,000 USDC (the cap is per month across offerings); A buys 100 tokens | [`f4fd5d69…`](https://stellar.expert/explorer/testnet/tx/f4fd5d69519b09839cae2c414e5f98d0d2fa628d160f83c108d424a1b9b97403), [`9b3a9474…`](https://stellar.expert/explorer/testnet/tx/9b3a9474451c883045be4005320064208dc1d8c64c9ded5b59da33bb83d5e5a5) |
| 19 | Investor B tries to cancel the offering: rejected (6222 NotOwner) | [`b6c2da8d…`](https://stellar.expert/explorer/testnet/tx/b6c2da8dbd381c7884b1d3bd8e1e5643920fbc94ef0b2571dcaa55909c44b0e1) |
| 20 | The owner cancels the offering | [`7ab128c2…`](https://stellar.expert/explorer/testnet/tx/7ab128c2b8b7ee3a13a8f838a5eb70d7c7ccf87578e68ecc7e614acf85c1fa6a) |
| 21 | Refund: anyone refunds investor A; the money and the allowlist room come back | [`42a52035…`](https://stellar.expert/explorer/testnet/tx/42a52035d494e23b636bb9f4b2b25fedefd8465b1827d340df880fddf6eadef7) |
| 22 | The owner withdraws the tokens of the failed offering | [`2d6740b7…`](https://stellar.expert/explorer/testnet/tx/2d6740b753e66e8ffb072c2f0c3c31ec34904af62d52c892339bfdee900fd6cc) |
| 23 | Anyone finalizes: 800 of 1,000 sold, the 200 unsold tokens are burned; the offering moves to Successful | [`72c1fc24…`](https://stellar.expert/explorer/testnet/tx/72c1fc24aa46ea35ecfb4f6d12fbd4dec2ac9a0644eac8fb8826ba37cbd0ee88) |
| 24 | Release: anyone delivers the tokens to investors A (300) and B (500) | [`40808bac…`](https://stellar.expert/explorer/testnet/tx/40808bac73c623af3d4963c805843f9d6e9321df1fa55017fc55f9eb9580a4c6) |
| 25 | Late cooling-off by investor A: rejected, the offering is decided (6225 NotOpen) | [`68350463…`](https://stellar.expert/explorer/testnet/tx/6835046308df8845fa65d73e37cd224ef2301ad6ad526b985a2c7876f1be3055) |
| 26 | The owner withdraws the 8,000 USDC raised, in two legs: 7,000 to the treasury, 1,000 to investor B | [`04659f8b…`](https://stellar.expert/explorer/testnet/tx/04659f8b71f9386b4f87b3ca3332e443eed23153c00f6e54e9316640c1d9464d) |

### L6 demonstration

`scripts/demo-offer-distributor.sh` exercises the distributor of `t1-demo-4`: the treasury (its owner) pays from its own account, and the distributor's balance stays zero throughout. Rejected calls are submitted anyway, as in the L4 demonstration, and the script checks every read and the final balances itself.

The distributor was first deployed as 0.1.0 (`e488d1f6…`, from `6e8deb5`) and upgraded in place to 0.2.0 by the platform identity, its upgrader ([`a1a171a4…`](https://stellar.expert/explorer/testnet/tx/a1a171a4d9d83630edc306956d42842b7f087e4efbe27dfcf6cf2b592f01ca41)); the ids paid before the upgrade still read as paid after it. Run on 2026-11-13 against 0.2.0, from `f4e3ef1`:

| Step | What | Transaction |
|---|---|---|
| 1 | The treasury distributes 150 USDC: 100 to investor A, 50 to investor B | [`718619da…`](https://stellar.expert/explorer/testnet/tx/718619da8721b00dd902934dcfbe11c96937f1e2fcd16a22172eab6b80bc619b) |
| 2 | The reads: the id is paid, the next one is not, and the distributor holds nothing | simulated reads |
| 3 | Idempotency: the same distribution sent again (6307 AlreadyPaid) | [`5077b42f…`](https://stellar.expert/explorer/testnet/tx/5077b42ff11162305c094fd962a9502f19dfcc0625461e8579e15eaf1bc174bf) |
| 4 | Authorization: investor A, with money of its own, is not the owner (6300 NotOwner) | [`29179cdc…`](https://stellar.expert/explorer/testnet/tx/29179cdc23da9b37b356a5f22ac35d8223d006635ebfec3b3d8032d6ce31fb6d) |
| 5 | A correction is a new distribution: 25 USDC more to investor B under a new id | [`bb3604c2…`](https://stellar.expert/explorer/testnet/tx/bb3604c2eda68b732f1064d3da130e0aa1b3ffe348ec1ae58cdcd05103ca273e) |
| 6 | The platform pauses the distributor | [`e554bc08…`](https://stellar.expert/explorer/testnet/tx/e554bc0832f419e6c7722378fbc0645dfdd6b3105fa0971ff3b8f047fab33e8b) |
| 7 | Pause: a distribution while paused (1000 EnforcedPause) | [`67ad6f88…`](https://stellar.expert/explorer/testnet/tx/67ad6f880952e78965fb7a532c031ea1699c561454bc7c3b136b783fed559777) |
| 8 | Only the owner unpauses | [`d2a22982…`](https://stellar.expert/explorer/testnet/tx/d2a229825f86299e75f2b125e01733809255a31341b168af2381be848b29f82f) |
| 9 | All or nothing: a list with a recipient that has no USDC trustline fails in simulation (asset code 13); nothing is signed or sent | simulation only |
| 10 | A payout to the asset's own contract would be stranded there (6306 InvalidRecipient) | [`adb722b8…`](https://stellar.expert/explorer/testnet/tx/adb722b8f835b00d7079e88f90896cf5c29bdcf8bdeb7c80f5ecc93db00f5ac2) |

Distribution ids of the run: `9892da96…21fa` (step 1) and `a60ab58a…ff3a` (step 5). Each run pays 100 USDC to investor A and 75 to investor B; two earlier runs against 0.1.0 did the same.

### L7 demonstration

`scripts/demo-offer-holdings-distributor.sh` exercises the holdings distributor of `t1-demo-4`, whose 800 quotas are held by investor A (300) and investor B (500). Its owner is `bwb-testnet-issuer`, a testnet account standing in for an issuer's treasury. Claims are sent by a third account: nobody signs for a holder. Rejected calls are submitted anyway, as in the L4 demonstration, and the script checks every read and the final balances itself.

The distributor was first deployed as 0.1.0 (`897653d7…`, from `d38e615`) and upgraded in place to 0.2.0 by the platform identity, its upgrader ([`65e15934…`](https://stellar.expert/explorer/testnet/tx/65e15934ca37cd52e219a2e8b5019c2c0febae794e0e06dc35b3f7cbcfba031c)); what each holder was paid before the upgrade still reads the same after it. Run on 2026-11-26 against 0.2.0:

| Step | What | Transaction |
|---|---|---|
| 1 | Authorization: investor A, with money of its own, is not the owner (6400 NotOwner) | [`f411c85b…`](https://stellar.expert/explorer/testnet/tx/f411c85be02f73a47f737de303a57fd91d0e779cd380a927cfe8b1f8444d4c25) |
| 2 | The issuer deposits 800 USDC, 1 USDC per quota; no holder is touched | [`4c0c0b36…`](https://stellar.expert/explorer/testnet/tx/4c0c0b364cb72b0d66fb61b8b6e503c0acb9f2254db71babf408a6af1951b612) |
| 3 | A third party claims for investor A: 300 USDC go to A, nobody signs for A | [`35bdb43a…`](https://stellar.expert/explorer/testnet/tx/35bdb43af6be449e01e7dd7dc7311b7b5588361dbe1d7ee20f93116c36e7ac15) |
| 4 | A claim for both: A was paid and is passed over, B receives 500 | [`07a2bfa5…`](https://stellar.expert/explorer/testnet/tx/07a2bfa5fd3481d863ee03d21dd6f2ac49c6cabbde7229ee51d9f832cc6c26a7) |
| 5 | A second deposit, 80 USDC: each holder is owed only the difference | [`26fbe8eb…`](https://stellar.expert/explorer/testnet/tx/26fbe8eb8200876a90b1c4387a632d61461531675a5f3d62707fcab62da5462f) |
| 6 | The platform pauses the distributor | [`fde06bcf…`](https://stellar.expert/explorer/testnet/tx/fde06bcfe3d46b5584e3ac13689dca868cfa76c63b44849ebff0108e399f48f9) |
| 7 | Pause: a deposit while paused (1000 EnforcedPause) | [`3cd6b63a…`](https://stellar.expert/explorer/testnet/tx/3cd6b63aa3a1663297f903e82a11ea90e8d97a9752ec16fd9a7b6313e4265a27) |
| 8 | A claim while paused fails in simulation (1000); nothing is sent | simulation only |
| 9 | The issuer withdraws the 80 USDC while paused, into its own account | [`b8034dae…`](https://stellar.expert/explorer/testnet/tx/b8034dae5bad215627b307c73a83986d78381d094beb59c3e45dd05a8e932f09) |
| 10 | Only the owner unpauses | [`7fe6d26b…`](https://stellar.expert/explorer/testnet/tx/7fe6d26b585ae0e6267a7f3825cb1501cb648fd64aafe1ceffb9a90ebc42796d) |
| 11 | A claim the distributor cannot pay: both holders are skipped with `claim_skipped`, the call succeeds and their shares stay owed | [`a88f46e3…`](https://stellar.expert/explorer/testnet/tx/a88f46e3499224ec4529641b32921384243ff4d32a9413f73a14d4fa94ea3a9c) |
| 12 | The issuer puts the 80 USDC back with a plain transfer on the asset | [`0302bd78…`](https://stellar.expert/explorer/testnet/tx/0302bd78cae91955425239e6b5a781dee3f48df5a1a90e6ee0562291ad54eaaf) |
| 13 | The same claim now pays both: 30 to A, 50 to B | [`32041b7c…`](https://stellar.expert/explorer/testnet/tx/32041b7cf92222da0779b2b86a320392d91a97a3c04cd3df789c5b0ed83466ab) |
| 14 | Authorization: investor A cannot withdraw (6400 NotOwner) | [`3ae5ef6d…`](https://stellar.expert/explorer/testnet/tx/3ae5ef6d3f8950c0d4e08f5d0f97feb6a42e9a82ac4969fad393f710bddacfb4) |

Each run deposits 880 USDC and pays 330 to investor A and 550 to investor B; the distributor ends holding what it held before, nothing. Two earlier runs against 0.1.0 did the same.

### L8 demonstration

`scripts/deploy-factories.sh` set the factories up on 2026-12-04: it uploaded the four WASMs, deployed the three factories, had the allowlist's admin grant `allocator` to the Offer factory, and had the owner add the hot key as deployer on each. `scripts/demo-offer-factory.sh` then creates a whole offering through them and checks every read itself. The rejected creation is submitted anyway, as in the L4 demonstration. Run on 2026-12-04 for `l8-demo-1`:

| Step | What | Transaction |
|---|---|---|
| 1 | Authorization: investor A, not a deployer, tries to create the offering (6500 NotDeployer) | [`c0d4f5e1…`](https://stellar.expert/explorer/testnet/tx/c0d4f5e187397006d930523fe9a2dabb1390d44b984bfe848dcdcc429336f866) |
| 2 | The hot key creates the token and the sale contract in one transaction: supply minted to the sale, `sale` granted, sale activated | [`621bfa10…`](https://stellar.expert/explorer/testnet/tx/621bfa104b9c5d994f71e10bf2a0e190812503696d8469c231bc7d589f7fb255) |
| 3 | The reads: the call returned the addresses `offer_addresses` gave before it; the sale holds the whole supply of 1,000; the token's admin is the treasury and its upgrader the platform; the sale is Active, its owner the treasury and its pauser the platform; it holds the allowlist's `sale` role | simulated reads |
| 4 | The same call again: the salt is used, the simulation refuses it and nothing is sent | simulation only |
| 5 | The hot key allows investor A 1,000 USDC; A buys 10 tokens from the new sale | [`33b07138…`](https://stellar.expert/explorer/testnet/tx/33b07138941a4023b4383759d5e7faa355dab0b435c43cefe70cf64783ae0ac9), [`ad0a6865…`](https://stellar.expert/explorer/testnet/tx/ad0a6865ece1d140a77ae3d92d4c0c1990759cb0a6a48694414df06d94b181a4) |
| 6 | The hot key creates the offering's distributor, owned by the treasury, through its factory | [`7190b989…`](https://stellar.expert/explorer/testnet/tx/7190b9892d2692949ecabbf15e513b1b8a154cb01a4b6de71ee74ea59a8c0674) |
| 7 | The hot key creates the offering's holdings distributor, owned by `bwb-testnet-issuer` and tied to the new token, through its factory | [`94d52389…`](https://stellar.expert/explorer/testnet/tx/94d52389ae4f64823eebf3a847c1a883510e68c5b2d84364fac8715c10dd7c15) |

A second run created `l8-demo-2` the same way. The first creation was charged 37.26 XLM and the second 1.25 XLM: the first paid the rent that extends the token's and the sale's code entries to their maximum lifetime.

On the same day the three factories were upgraded in place by their owner to the code after the review round (`set_wasm_hash` refuses an unknown name with 6502), and the demo ran again against it as `l8-demo-4`. On 2026-12-07 the Offer factory was upgraded once more, after a module rename that changed its WASM hash and nothing else, and the demo ran as `l8-demo-5`.

## Build and test

Rust toolchain, target and components are pinned in `rust-toolchain.toml`;
`rustup` installs them on first use. The [Stellar CLI](https://developers.stellar.org/docs/tools/cli/install-cli)
(28.x) is needed to build the WASM and to deploy: OpenZeppelin 0.7.2 enables
soroban-sdk's spec-shaking feature, which only builds through the CLI.

```bash
rustup show                     # installs the pinned toolchain and wasm32v1-none
cargo fmt --all -- --check
scripts/test.sh                 # builds the fixtures, runs scripts/defindex-vault.test.sh, then cargo test --workspace
cargo clippy --all-targets --workspace -- -D warnings
stellar contract build          # WASM to target/wasm32v1-none/release/
```

CI runs exactly these four commands on every pull request. Run the tests through
`scripts/test.sh`: the upgrade tests of the five contracts and the three
factories swap to second WASMs, and the factories' tests deploy the real token,
sale and distributors from their WASMs, all of which only the Stellar CLI
builds. The script builds them into `target/fixtures/` first. A plain
`cargo test` before that fails one test per crate with a hint saying so.
The same run includes each contract's `fuzz` module (proptest, 256 cases by
default; set `PROPTEST_CASES` to run more) and the `integration-tests`
crate, which deploys the WASMs through the real factories and moves the
ledger clock in-process. `scripts/test.sh` also runs
`scripts/defindex-vault.test.sh`, the offline checks of the DeFindex vault
script (help, refusals, dry run, manifest written).

## Deploy

Offerings are created through the factories. Set them up once per network,
then create each offering with one call to the Offer factory and each
distributor with one call to its factory:

```bash
NETWORK=testnet scripts/deploy-factories.sh   # uploads, deploys the three factories, grants allocator, adds the deployer
stellar contract invoke --network testnet --source bwb-testnet-deployer --id <offer-factory> -- create_offer \
  --salt <sha256("bwb:<offering-id>:offer")> --treasury G... \
  --metadata '{"name":"...","symbol":"...","offer_uri":"ipfs://..."}' --supply 1000 \
  --config '{"price":"100000000","cooling_off_secs":432000,"min_success_percent":75}' --caller <hot key>
stellar contract invoke --network testnet --source bwb-testnet-deployer --id <offer-distributor-factory> -- create \
  --salt <sha256("bwb:<offering-id>:distributor")> --owner G... --caller <hot key>
stellar contract invoke --network testnet --source bwb-testnet-deployer --id <offer-holdings-distributor-factory> -- create \
  --salt <sha256("bwb:<offering-id>:holdings_distributor")> --owner G... --token C... --caller <hot key>
```

`scripts/deploy-factories.sh` is re-runnable: a factory already in the manifest
is not deployed again, and the role and deployer steps are skipped when a read
shows them done. Where the owner is a multisig, it prints the last two steps to
send through it. `scripts/lib/offering.sh` computes the salts
(`offering_salt <offering-id> <role>`), and `create_offer`'s caller signs
nothing but that call. `scripts/demo-offer-factory.sh` runs the whole sequence
on testnet and records the offering in the manifest.

The Tranche 1 offerings were deployed contract by contract, without the
factories, with `scripts/deploy.sh`:

```bash
stellar keys generate <identity> --network testnet --fund
NETWORK=testnet scripts/offering-addresses.sh <offering-id>   # token and sale addresses
NETWORK=testnet SOURCE=<identity> OFFERING=<offering-id> scripts/deploy.sh offer-token -- \
  --power_holders '{"admin":"G...","xfer_admin":"G...","pauser":"G...","upgrader":"G..."}' \
  --metadata '{"name":"...","symbol":"...","offer_uri":"ipfs://..."}' \
  --supply 1000 --initial_holder <sale address> --whitelist '[]'
NETWORK=testnet SOURCE=<identity> OFFERING=<offering-id> scripts/deploy.sh offer-sale -- \
  --power_holders '{"owner":"G...","pauser":"G...","upgrader":"G..."}' \
  --contracts '{"token":"<token address>","payment_asset":"<USDC contract>","allowlist":"<allowlist>"}' \
  --config '{"price":"100000000","cooling_off_secs":432000,"min_success_percent":75}'
```

The sale contract is then granted `sale` on the allowlist by an allocator and
activated by anyone (both in `scripts/demo-offer-sale.sh`).

An offering's distributor takes only its three powers; the owner is the
treasury that will pay:

```bash
NETWORK=testnet SOURCE=<identity> OFFERING=<offering-id> scripts/deploy.sh offer-distributor -- \
  --power_holders '{"owner":"G...","pauser":"G...","upgrader":"G..."}'
```

An offering's holdings distributor takes its three powers and the two
contracts it works with; the owner is the issuer's treasury, which deposits
the returns:

```bash
NETWORK=testnet SOURCE=<identity> OFFERING=<offering-id> scripts/deploy.sh offer-holdings-distributor -- \
  --power_holders '{"owner":"G...","pauser":"G...","upgrader":"G..."}' \
  --contracts '{"token":"C...","payment_asset":"C..."}'
```

The global allowlist takes no `OFFERING`; its admin and initial allocators are
constructor arguments:

```bash
NETWORK=testnet SOURCE=<identity> scripts/deploy.sh offer-allowlist -- \
  --admin "$(stellar keys address bwb-testnet-platform)" \
  --allocators "[\"$(stellar keys address bwb-testnet-deployer)\"]"
```

An offering's token and sale contract live at addresses derived from the
deployer and the offering identifier, so both are known before either is
deployed and a retry finds the same ones. The script builds the crate, uploads
the WASM, deploys with the constructor arguments given after `--`, and records
contract ID, salt, WASM hash, deploy transaction, deployer, toolchain versions
and explorer links in `deployments/<network>.json`. Administrative powers are
constructor arguments; the deployer identity only pays fees. Pass `--network`
explicitly to any manual `stellar` command: a `STELLAR_NETWORK` in your
environment otherwise wins.

`OFFERING=<offering-id> scripts/demo-offer-token.sh` then exercises a deployed
token on testnet: transfers allowed and rejected by the whitelist, pause,
admin transfer, unauthorized calls and burn. `STAGE=1 scripts/demo-offer-sale.sh`
and, once the cooling-off window has run out, `STAGE=2` exercise the two demo
sale contracts end to end; both stages ran on testnet (2026-10-27 and
2026-10-29), their hashes are under L4 demonstration above. Rejected calls
are submitted anyway, so each rejection is
a failed transaction on the ledger with its error code
(`scripts/lib/send_rejected.py`): a call that touches only its own storage
names its keys; a call that reaches other contracts, such as a purchase,
reuses the simulated footprint of a passing twin.

## License

Everything in this repository is licensed under [Apache 2.0](../LICENSE).

## Contact

- Website: [bwbi.com.br](https://bwbi.com.br)
- Email: contato@bwbi.com.br
