# offer-distributor-factory

- **What it does.** Creates an offering's [`offer-distributor`](offer-distributor.md), the contract that pays a list of recipients in one call from its owner's account. `create(salt, owner, caller)` deploys one with the given owner and the stored platform address as its `pauser` and `upgrader`, and returns its address.
- **Scope.** One instance per network. Nothing is wired after the creation: the distributor takes only its three powers.
- **Who uses it.** The platform hot key, as a deployer, calls `create`. The platform multisig, the owner, adds and removes deployers, sets the WASM hash and the platform address, and replaces the factory's code.
- **Where it comes from.** A port of Base's `TokenDistributorFactory`, built on `factory-core` like the other two factories.

**Delivered in L8.** Testnet deployment: [`deployments/testnet.json`](../deployments/testnet.json), offerings `l8-demo-1` to `l8-demo-5`; `scripts/demo-offer-factory.sh` exercises it. The design decisions are on issue [#30](https://github.com/BWB-Labs/bwb-stellar/issues/30). The roles, the shared functions, their events and errors, the one-time setup and the differences from Base common to the three factories are in [offer-factory.md](offer-factory.md); this page adds what is particular to this one.

## Constructor

`__constructor(owner, platform, wasm_hash)`:

| Argument | Meaning |
|---|---|
| `owner` | The Platform multisig |
| `platform` | The address that becomes `pauser` and `upgrader` of every distributor created here |
| `wasm_hash` | The uploaded code of `offer-distributor`, stored under the name `distributor` |

No deployer yet: the owner adds them. The construction emits `wasm_hash_set`, then `configured`.

## Calls

Besides the shared functions ([offer-factory.md](offer-factory.md#shared-functions)):

| Call | Signed by | What it does |
|---|---|---|
| `create(salt, owner, caller)` | `caller` = a deployer | Deploys a distributor with `{owner, pauser: platform, upgrader: platform}` and returns its address |
| `distributor_address(salt)` | nobody | The address `salt` gives, whether or not the distributor was created yet |
| `platform()` | nobody | The stored platform address |
| `set_platform(platform)` | owner | Changes the `pauser` and `upgrader` of later distributors |

`owner` is the treasury that will pay, chosen by the backend for each offering ([offer-distributor.md](offer-distributor.md#powers)). The backend derives `salt` from the offering id, `sha256("bwb:<offering-id>:distributor")`, and the factory deploys under it directly. A salt already used fails in the host with `Error(Storage, ExistingValue)`, so a call sent twice cannot create a second distributor; `distributor_address(salt)` gives the address when a response was lost. The deployer's signature over `create` is the whole authorization.

## Events

Data fields are listed in sorted name order. The shared `deployer_set`, `wasm_hash_set` and `upgraded` are in [offer-factory.md](offer-factory.md#events).

| Event | Topics | Data | When |
|---|---|---|---|
| `configured` | `configured` | `{owner, platform}` | Construction, after `wasm_hash_set` |
| `created` | `created`, salt | `{distributor}` | `create`, after the distributor's own `configured`, which carries its powers |
| `platform_set` | `platform_set` | `{platform}` | `set_platform` |

## Errors

Only the shared 6500 `NotDeployer` ([offer-factory.md](offer-factory.md#errors)); 6700–6799 is kept for this factory. The distributor's constructor checks nothing, so a creation fails only on the caller, a used salt, or a hash that was never uploaded, the last two as host errors.

## Storage and expiry

Instance storage only: the shared entries and the platform address. Every state-changing call, a creation included, tops the instance up to the network maximum once it falls a month below it.

## Tests

In `src/test/`, against the real `offer-distributor` deployed from its WASM ([offer-factory.md](offer-factory.md#tests)):

| Module | Covers |
|---|---|
| `create` | The constructor stores everything and emits `wasm_hash_set` then `configured`; `create` deploys a distributor with the given owner and the stored platform, with the exact `created`; different salts give separate distributors; a used salt fails; a non-deployer gets 6500; a deployer must sign, and its signature over `create` is all the call needs; a new platform reaches only later distributors; only the owner changes it; a hash never uploaded fails the creation |
| `upgrade` | Swap to `offer-distributor-factory-upgrade-fixture` with the exact `upgraded` event; the stored state survives; the upgraded code can upgrade again; a hash never uploaded fails; a deployer, the platform address and a stranger cannot swap |
| `fuzz` | Property tests at proptest's default 256 cases: random salts and owners land at the address the salt gives, by the factory's prediction and the host's derivation, owned as asked; the same salt again fails with `Error(Context, InvalidAction)` and leaves the first; a caller that is not a deployer, a removed one included, gets 6500 and creates nothing |
