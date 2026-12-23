# offer-factory

- **What it does.** Creates an offering's token and sale contract in one call. `create_offer` deploys `offer-token`, mints its whole supply to the sale's address, deploys `offer-sale` there, grants the sale the `sale` role on the allowlist and activates it. The offering is Active when the call returns, and if any step fails nothing is created.
- **Scope.** One instance per network. Two more factories create an offering's distributors: [`offer-distributor-factory`](offer-distributor-factory.md) and [`offer-holdings-distributor-factory`](offer-holdings-distributor-factory.md). The three share one library, `factory-core`, described on this page.
- **Who uses it.** The platform hot key, as a deployer, calls `create_offer`. The platform multisig, the owner, adds and removes deployers, sets the WASM hashes and the stored values, and replaces the factory's code.
- **Where it comes from.** It takes the place of Base's `OfferTokenFactory` and `OfferTokenSaleFactory`, which create one contract each. Here the token and the sale are created together, because each needs the other's address at construction: the token mints its whole supply to the sale (ADR 0006), and the sale is tied to the token.

**Delivered in L8.** Testnet deployment: [`deployments/testnet.json`](../deployments/testnet.json), offerings `l8-demo-1` to `l8-demo-5`; `scripts/deploy-factories.sh` sets the three factories up and `scripts/demo-offer-factory.sh` exercises them. The design decisions are on issue [#30](https://github.com/BWB-Labs/bwb-stellar/issues/30). The cross-cutting rules are in [interface.md](interface.md).

## Creating an offering

```mermaid
sequenceDiagram
    participant HK as Platform hot key (a deployer)
    participant F as Offer factory
    participant T as offer-token
    participant S as offer-sale
    participant A as offer-allowlist

    HK->>F: create_offer(salt, treasury, metadata, supply, config, caller)
    Note over F: checks the caller is a deployer (6500)<br/>derives the token's and the sale's salts<br/>computes the sale's address
    F->>T: deploy, minting the whole supply to the sale's address
    Note over T: event initialized
    F->>S: deploy at that address, tied to the token
    Note over S: event configured
    F->>A: grant_role(sale, "sale", factory)
    Note over A: event role_granted
    F->>S: activate
    Note over S: Preparing to Active<br/>event activated
    Note over F: event offer_created (salt, token, sale)
    F-->>HK: (token, sale)
```

- **One transaction, all or nothing.** A refusal at any step undoes the steps before it: no token without its sale, and no supply minted to an address with no contract. In Tranche 1 the deploy script needed four transactions for the same result, and the tokens waited at the sale's address whenever a later step failed ([interface 5.1](interface.md#51-deploying-an-offering)).
- **The salt fixes both addresses.** The backend derives `salt` from the offering id, `sha256("bwb:<offering-id>:offer")` (`scripts/lib/offering.sh`). The factory derives the token's salt as `sha256(salt ‖ "token")` and the sale's as `sha256(salt ‖ "sale")`, and deploys both under its own address. So the addresses follow from the factory and the salt alone: not from who calls, and not from the offering's values. `offer_addresses(salt)` returns them, before or after the creation.
- **A salt is used once.** A second `create_offer` with the same salt fails in the host with `Error(Storage, ExistingValue)` and leaves the first offering as it was. A call sent twice therefore cannot create a second token and sale. When a response is lost, `offer_addresses(salt)` gives the addresses, and a read on them shows whether the creation went through.
- **One signature.** The deployer signs `create_offer` and nothing under it. The factory deploys as itself and is the allowlist's direct caller, which is all the authorization the grant needs ([Authorization](#authorization)).
- **What every offering shares is stored, not passed.** The allowlist, the payment asset and the platform address that becomes `pauser` and `upgrader` of each token and sale are values in the factory. A deployer chooses only the offering's own values.

## Roles

Two roles, the same on all three factories. They come from `factory-core`, a library each factory builds on: a `Factory` trait with the shared functions below and the storage they use. A factory implements the trait and adds its typed create function and the values it stores.

| Role | Held by | Can |
|---|---|---|
| `owner` | Platform multisig | `set_deployer`, `set_wasm_hash`, the factory's own setters, `upgrade` |
| `deployer` | Platform hot key | the create function, nothing else |

**The owner** is one stored address, set at construction, with no transfer function. The owner's functions take no caller argument: each asks for the stored owner's signature and nobody else's. So a call signed by another account fails at authorization, as a host error with no contract code.

**A deployer** is any account the owner added with `set_deployer(account, true)`; there may be several. The create function takes it as `caller`, the last argument, requires its signature first and then checks the role, so a signed account that is not a deployer gets 6500. The owner is not a deployer unless it adds itself.

**No pauser and no separate upgrader.** On the other contracts the owner is a treasury, so the platform needs powers of its own. Here the owner is the platform. Removing the deployers stops creation.

**The Offer factory is an Allocator.** To grant each new sale the `sale` role, the factory itself holds `allocator` on the allowlist, granted once by the allowlist's admin. Its code grants `sale` only to the sale it has just created, in the same call. A leaked hot key gains nothing through it: as an Allocator it can already grant `sale` to any contract ([offer-allowlist.md](offer-allowlist.md#roles)).

### Shared functions

| Call | Signed by | What it does |
|---|---|---|
| `owner()` | nobody | The owner |
| `is_deployer(account)` | nobody | Whether `account` may create |
| `set_deployer(account, allowed)` | owner | Adds or removes a deployer. Setting the value an account already has changes nothing and still emits `deployer_set`. |
| `wasm_hash(name)` | nobody | The hash later creations deploy under `name`; nothing for a name never set |
| `set_wasm_hash(name, hash)` | owner | Changes what later creations deploy under `name`. Contracts that already exist keep their code. `name` must be one the factory uses (here `token` or `sale`); any other fails with 6502. The hash is not checked: one never uploaded fails the next creation. |
| `upgrade(new_wasm_hash)` | owner | Replaces the factory's own code; storage is kept and the constructor does not run again. The contracts it created are not touched. |
| `schema_version()` | nobody | The storage layout version, 1 |

`upgrade` takes no `operator`, unlike `upgrade(new_wasm_hash, operator)` on the other contracts: the owner is the only account that can upgrade, and the call asks for its signature directly.

The Offer factory stores its hashes under the names `token` and `sale`; each distributor factory stores one, under `distributor`.

## Constructor

`__constructor(owner, config, wasm_hashes)`:

| Argument | Meaning |
|---|---|
| `owner` | The Platform multisig |
| `config` | `{allowlist, payment_asset, platform}`: the global `offer-allowlist`, the asset investors pay with (USDC in production), and the platform address that becomes `pauser` and `upgrader` of every token and sale |
| `wasm_hashes` | `{token, sale}`: the uploaded codes of `offer-token` and `offer-sale` |

There is no deployer yet: the owner adds them. The construction emits one `wasm_hash_set` per hash, then `configured`.

**One-time setup per network,** done by `scripts/deploy-factories.sh` for all three factories:

1. Upload the token, sale and two distributor WASMs.
2. Deploy the three factories with their owner, stored values and hashes.
3. The allowlist's admin grants `allocator` to the Offer factory.
4. The owner adds the platform hot key as deployer on each factory.

On testnet the owner and the platform address are both the `bwb-testnet-platform` identity, and the deployer is the hot key.

## Calls

| Call | Signed by | What it does |
|---|---|---|
| `create_offer(salt, treasury, metadata, supply, config, caller)` | `caller` = a deployer | Creates the token and the sale, wired and Active, and returns `(token, sale)` |
| `offer_addresses(salt)` | nobody | `(token, sale)`: the addresses `salt` gives, whether or not they were created yet |
| `config()` | nobody | `{allowlist, payment_asset, platform}` |
| `set_allowlist(allowlist)` | owner | Changes the allowlist later sales are tied to. The factory needs `allocator` on the new one before the next creation. |
| `set_payment_asset(payment_asset)` | owner | Changes the asset later sales are paid in. The Holdings distributor factory stores its own payment asset: a change of asset is made on both, each with its own call. |
| `set_platform(platform)` | owner | Changes the `pauser` and `upgrader` of later tokens and sales |

A stored value reaches only the offerings created after it changes. Offerings that exist keep what they were built with.

**What `create_offer` builds.**

| Contract | Argument | Value |
|---|---|---|
| `offer-token` | `admin`, `xfer_admin` | `treasury` |
| | `pauser`, `upgrader` | the stored `platform` |
| | `metadata` | `{name, symbol, offer_uri}`, as passed |
| | `supply` | as passed, minted whole to the sale |
| | `initial_holder` | the sale's address |
| | `whitelist` | empty: the token whitelists its initial holder by itself |
| `offer-sale` | `owner` | `treasury` |
| | `pauser`, `upgrader` | the stored `platform` |
| | `contracts` | `{token, payment_asset, allowlist}`: the new token and the two stored values |
| | `config` | `{price, cooling_off_secs, min_success_percent}`, as passed |

`treasury` is the tokenizer's treasury. One stored platform address serves as both `pauser` and `upgrader`.

**What it checks.** Only the caller. The token's and the sale's constructors check every parameter, `activate` checks the wiring, and a refusal by any of them fails the whole call ([Errors](#errors)). The factory validates nothing itself.

## Two creations at once

Two `create_offer` calls simulated on the same ledger state cannot both succeed: each grants `sale` on the allowlist, which writes the next position of the role's member list, and both footprints declare the same position. The second fails once included and creates nothing. The backend sends one at a time or simulates again ([interface 5.1](interface.md#51-deploying-an-offering)).

## Changing the token and sale code

The two hashes are changed by two `set_wasm_hash` transactions. Between them the factory holds a new token with the old sale, or the reverse, and a `create_offer` in that window would deploy a pair that was never tested together. The owner closes the window by stopping creation first:

1. Upload the new WASMs.
2. `set_deployer(hot key, false)`.
3. `set_wasm_hash("token", ...)` and `set_wasm_hash("sale", ...)`, in either order.
4. Read `wasm_hash("token")` and `wasm_hash("sale")` and compare them with the uploaded hashes.
5. `set_deployer(hot key, true)`.

Each step is its own transaction, since a Stellar transaction carries one contract call. Changing one hash alone needs no pause when the new code keeps the same constructor arguments and the same behaviour toward the other contract.

## Cost

One `create_offer`, measured with the factory and both children built to WASM, against mainnet's limits:

| Resource | Used | Limit |
|---|---|---|
| CPU instructions | 7.1 M | 400 M |
| Memory | 13.7 MB | 41.9 MB |
| Write entries | 9 | 200 |
| Events | 2,064 B | 16,384 B |

On testnet the first creation was charged 37.26 XLM and the second 1.25 XLM. The first pays the rent that extends the token's and the sale's code entries to the maximum lifetime; later creations find them extended. Mainnet's rent rates were not checked.

## Authorization

The deployer signs one authorization entry: its root is `create_offer(salt, treasury, metadata, supply, config, caller)` with those exact arguments, and it has no sub-invocation. The factory deploys the two contracts as their deployer and calls the allowlist and `activate` as itself, and none of those needs an entry. The hot key is also the transaction's source, so it can use source-account credentials ([interface 4.3](interface.md#43-signing-rules)).

Since the signature covers every argument, it creates that offering and no other. A signed authorization stays usable until its expiry ledger, but its salt can be used only once.

## Differences from Base

- **Three factories instead of four.** Base has one factory each for the token, the sale, the distributor and the holdings distributor. Here the token and the sale are created together, because each needs the other's address at construction.
- **`create_offer` also grants the allowlist role and activates.** Base's backend sends those as separate transactions. This reverses the team's answer to the Base audit's NF-06, recorded on [#59](https://github.com/BWB-Labs/bwb-stellar/issues/59).
- **No beacon.** `set_wasm_hash` changes only the contracts created afterwards; each existing one is upgraded through its own `upgrader`. A fleet upgrade through CAP-85 is tracked in [#82](https://github.com/BWB-Labs/bwb-stellar/issues/82).
- **No `SafeAddressRegistry`.** Base's is a manual address book the factories never write to. Here the factories' events, stored by the L5 indexer, are the record.
- **Every create takes a `salt`,** so the addresses are known before the call and a retry cannot create twice. Base predicts addresses from the factory's nonce.
- **The allowlist, the payment asset and the platform's `pauser` and `upgrader` are stored in the factory,** not passed by the caller.
- **No parameter validation in the factory.** The contracts it creates check their own.
- **Events carry only the salt and the new addresses.** The token's `initialized` and the sale's `configured`, in the same transaction, carry every parameter.
- **The role is `deployer`,** where Base says controller.
- **The owner is a stored address with no transfer function,** as on the other contracts. Base's factories are `Ownable` and were transferred to the Safe after deploy.

## Events

Data fields are listed in sorted name order.

| Event | Topics | Data | When |
|---|---|---|---|
| `configured` | `configured` | `{allowlist, owner, payment_asset, platform}` | Construction, after the two `wasm_hash_set` |
| `offer_created` | `offer_created`, salt | `{sale, token}` | `create_offer`, last |
| `allowlist_set` | `allowlist_set` | `{allowlist}` | `set_allowlist` |
| `payment_asset_set` | `payment_asset_set` | `{payment_asset}` | `set_payment_asset` |
| `platform_set` | `platform_set` | `{platform}` | `set_platform` |

The shared events, from `factory-core`, are the same on the three factories:

| Event | Topics | Data | When |
|---|---|---|---|
| `deployer_set` | `deployer_set`, account | `{allowed}` | `set_deployer` |
| `wasm_hash_set` | `wasm_hash_set`, name | `{hash}` | Construction, once per hash; `set_wasm_hash` |
| `upgraded` | `upgraded` | `{from_schema_version, new_wasm_hash}` | `upgrade`, emitted by the old code |

Also emitted in a `create_offer`, before `offer_created`: the token's construction events (`initialized` among them), the sale's `configured`, the allowlist's `role_granted` for the sale, and the sale's `state_changed` and `activated`. A refused call emits nothing.

**Reading them.** `salt` is a topic of `offer_created`, so the backend matches a creation to its offering by it. The L5 indexer tracks the three factories and learns of each new token and sale from `offer_created`; the backend still inserts them into the indexer's tracked-contract tables to receive their own events.

## Errors

The shared codes, from `factory-core`, in the block 6500–6599:

| Code | Name | When |
|---|---|---|
| 6500 | `NotDeployer` | A signed caller that is not a deployer, on a create function |
| 6501 | `WasmHashNotSet` | No hash stored under the name a creation needs. The three factories store every hash they need at construction and nothing removes one, so they never return it. |
| 6502 | `UnknownWasmName` | `set_wasm_hash` with a name the factory stored no hash under at construction, a misspelling included |

The Offer factory has no code of its own; 6600–6699 is kept for it.

**A constructor's refusal does not reach the caller with its code.** The Soroban host hides a constructor's error from the contract that deployed it (soroban-env-host, `lifecycle.rs`: "constructor invocation has failed with error"). So when the token's or the sale's constructor refuses a parameter, the caller of `create_offer` gets `Error(Context, InvalidAction)`, not the token's 6007 `InvalidSupply` or 6008 `UriTooLong`, nor the sale's 6216 `InvalidConfig`. The original code appears only in the diagnostic events of the simulation. Whether the factory should validate parameters itself, so the backend gets a code, is an [open point](interface.md#11-open-points).

What does reach the caller unchanged:

- a refusal by the allowlist: OpenZeppelin's 2000 `Unauthorized` when the factory does not hold `allocator`;
- a refusal by the sale's `activate`, an ordinary call: for example 6216 for a supply above `MAX_SUPPLY` ([offer-sale.md](offer-sale.md#errors)).

Host errors, with no contract code: `Error(Storage, ExistingValue)` for a salt already used; a failed creation for a hash that was never uploaded, or for the two hashes stored under each other's names (each constructor then refuses the other's arguments); an authorization error for a missing signature, which is also what an owner function signed by anyone but the owner gets, since the owner's signature is the one missing ([interface 7.1](interface.md#71-codes)).

## Storage and expiry

Everything is in instance storage: the owner, one entry per deployer, one hash per name, the stored `config`, and OpenZeppelin's schema version. A removed deployer's entry is deleted.

**Policy.** Every state-changing call, a creation included, tops the instance up to the network maximum once it falls a month below it. The reads extend nothing. The token and the sale keep their own storage by their own rules ([offer-token.md](offer-token.md#storage-and-expiry), [offer-sale.md](offer-sale.md#storage-and-expiry)).

## Tests

`scripts/test.sh` builds the upgrade fixtures and the WASMs of the token, the sale and the two distributors into `target/fixtures/`, then runs the tests; CI runs the same script. The factories' tests deploy the real children from those WASMs, as a factory does on the network, beside the real allowlist and a Stellar Asset Contract standing in for USDC. A plain `cargo test` before that fails one test per crate with a hint saying so.

`factory-core` is tested in `src/test.rs` through a contract that implements the trait and adds nothing: the constructor's owner and schema version; adding and removing a deployer with the exact `deployer_set`; removing an account that is not a deployer; the owner is not a deployer; setting hashes by name with the exact `wasm_hash_set`; 6501 for a name with no hash; each owner function refused to another signer; a deployer must sign; a setter tops the instance up after a quiet month.

The Offer factory's modules:

| Module | Covers |
|---|---|
| `create` | The returned addresses are the ones the salt gives; the token built from the arguments and the stored platform; the sale built from the arguments and the stored values; the sale Active and holding `sale`, and the factory not holding it; `offer_created` last, after the children's events; an investor buys from a created offering with nothing done to it afterwards; different salts give separate offerings; the addresses do not depend on the caller or the values |
| `authorization` | A stranger, the owner, the platform address and the treasury cannot create (6500), and nothing is created; a removed deployer cannot create; a deployer must sign; the deployer's one signature over `create_offer`, with no sub-invocation, covers the whole creation; each setter refused to a deployer, the platform address and a stranger |
| `config` | The constructor stores everything and emits the two `wasm_hash_set` then `configured`; a new platform, payment asset or token hash reaches only later offerings; a new allowlist works once the factory is an Allocator there, and not before; a creation tops the instance up |
| `failure` | A used salt fails and leaves the first offering whole; a price of zero, a supply of zero and a URI too long each fail with `Error(Context, InvalidAction)` and create nothing, and the salt is free again; a supply `activate` refuses fails with the sale's 6216; a factory that is not an Allocator gets 2000 and creates nothing; a hash never uploaded fails the creation, for either name; hashes under each other's names fail the creation |
| `upgrade` | Swap to `offer-factory-upgrade-fixture`, a test-only second binary, with the exact `upgraded` event; the owner, the deployers, both hashes, the stored values and `schema_version` survive, and the offering created before is untouched; the upgraded code can upgrade again; a hash never uploaded fails; a deployer, the platform address and a stranger cannot swap |
| `fuzz` | Property tests at proptest's default 256 cases: a creation with random valid arguments lands at the addresses its salt gives, wired as asked, and the same salt again fails with `Error(Context, InvalidAction)` and leaves it whole; each argument out of the constructors' or `activate`'s bounds fails with their error and creates nothing; a caller that is not a deployer, a removed one included, gets 6500 and creates nothing |
