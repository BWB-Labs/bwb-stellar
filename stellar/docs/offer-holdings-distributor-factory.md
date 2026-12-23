# offer-holdings-distributor-factory

- **What it does.** Creates an offering's [`offer-holdings-distributor`](offer-holdings-distributor.md), the contract that pays an offering's returns to whoever holds its quotas. `create(salt, owner, token, caller)` deploys one owned by `owner`, tied to the offering's `token` and to the stored payment asset, with the stored platform address as its `pauser` and `upgrader`, and returns its address.
- **Scope.** One instance per network. Nothing is wired after the creation.
- **Who uses it.** The platform hot key, as a deployer, calls `create`. The platform multisig, the owner, adds and removes deployers, sets the WASM hash and the stored values, and replaces the factory's code.
- **Where it comes from.** A port of Base's `TokenDistributorByHoldingsFactory`, built on `factory-core` like the other two factories.

**Delivered in L8.** Testnet deployment: [`deployments/testnet.json`](../deployments/testnet.json), offerings `l8-demo-1` to `l8-demo-5`; `scripts/demo-offer-factory.sh` exercises it. The design decisions are on issue [#30](https://github.com/BWB-Labs/bwb-stellar/issues/30). The roles, the shared functions, their events and errors, the one-time setup and the differences from Base common to the three factories are in [offer-factory.md](offer-factory.md); this page adds what is particular to this one.

## Constructor

`__constructor(owner, config, wasm_hash)`:

| Argument | Meaning |
|---|---|
| `owner` | The Platform multisig |
| `config` | `{payment_asset, platform}`: the asset deposits come in and claims are paid in (USDC in production), and the address that becomes `pauser` and `upgrader` of every distributor created here |
| `wasm_hash` | The uploaded code of `offer-holdings-distributor`, stored under the name `distributor` |

No deployer yet: the owner adds them. The construction emits `wasm_hash_set`, then `configured`.

## Calls

Besides the shared functions ([offer-factory.md](offer-factory.md#shared-functions)):

| Call | Signed by | What it does |
|---|---|---|
| `create(salt, owner, token, caller)` | `caller` = a deployer | Deploys a distributor with `{owner, pauser: platform, upgrader: platform}` and `{token, payment_asset}`, and returns its address |
| `distributor_address(salt)` | nobody | The address `salt` gives, whether or not the distributor was created yet |
| `config()` | nobody | `{payment_asset, platform}` |
| `set_payment_asset(payment_asset)` | owner | Changes the asset later distributors pay in. The Offer factory stores its own payment asset: a change of asset is made on both, each with its own call. |
| `set_platform(platform)` | owner | Changes the `pauser` and `upgrader` of later distributors |

`owner` is the issuer's treasury ([offer-holdings-distributor.md](offer-holdings-distributor.md#powers)). `token` is the offering's quota token, which the Offer factory created; neither the factory nor the distributor's constructor checks that it is one. The backend derives `salt` from the offering id, `sha256("bwb:<offering-id>:holdings_distributor")`, and the factory deploys under it directly. A salt already used fails in the host with `Error(Storage, ExistingValue)`, so a call sent twice cannot create a second distributor; `distributor_address(salt)` gives the address when a response was lost. The deployer's signature over `create` is the whole authorization.

## Events

Data fields are listed in sorted name order. The shared `deployer_set`, `wasm_hash_set` and `upgraded` are in [offer-factory.md](offer-factory.md#events).

| Event | Topics | Data | When |
|---|---|---|---|
| `configured` | `configured` | `{owner, payment_asset, platform}` | Construction, after `wasm_hash_set` |
| `created` | `created`, salt | `{distributor}` | `create`, after the distributor's own `configured`, which carries its powers and its two contracts |
| `payment_asset_set` | `payment_asset_set` | `{payment_asset}` | `set_payment_asset` |
| `platform_set` | `platform_set` | `{platform}` | `set_platform` |

## Errors

Only the shared 6500 `NotDeployer` ([offer-factory.md](offer-factory.md#errors)); 6800–6899 is kept for this factory. The distributor's constructor checks nothing, so a creation fails only on the caller, a used salt, or a hash that was never uploaded, the last two as host errors.

## Storage and expiry

Instance storage only: the shared entries and the stored `config`. Every state-changing call, a creation included, tops the instance up to the network maximum once it falls a month below it.

## Tests

In `src/test/`, against the real `offer-holdings-distributor` deployed from its WASM ([offer-factory.md](offer-factory.md#tests)):

| Module | Covers |
|---|---|
| `create` | The constructor stores everything and emits `wasm_hash_set` then `configured`; `create` deploys a distributor from the arguments and the stored values, with the exact `created`; different salts give separate distributors; a used salt fails; a non-deployer gets 6500; a deployer must sign, and its signature over `create` is all the call needs; new stored values reach only later distributors; only the owner changes them; a hash never uploaded fails the creation |
| `upgrade` | Swap to `offer-holdings-distributor-factory-upgrade-fixture` with the exact `upgraded` event; the stored state survives; the upgraded code can upgrade again; a hash never uploaded fails; a deployer, the platform address and a stranger cannot swap |
| `fuzz` | Property tests at proptest's default 256 cases: random salts, owners and tokens land at the address the salt gives, by the factory's prediction and the host's derivation, wired as asked; the same salt again fails with `Error(Context, InvalidAction)` and leaves the first; a caller that is not a deployer, a removed one included, gets 6500 and creates nothing |
