#!/usr/bin/env bash
# One-time setup of the three factories on a network: upload the WASMs they
# deploy, deploy each factory, make the offer factory an allocator on the
# allowlist, and add the hot key as deployer on each.
#
#   scripts/deploy-factories.sh
#
# Re-runnable: a factory already in deployments/<network>.json is not
# deployed again, and the role and deployer steps are skipped when a read
# shows them done. A factory that exists keeps the hashes it stores: when
# one differs from what this run built, the script says so and changes
# nothing, since `set_wasm_hash` is the owner's decision.
#
# Environment:
#   NETWORK        stellar network name (default: testnet)
#   SOURCE         identity that pays for uploads and deploys (default on
#                  testnet: bwb-testnet-deployer)
#   OWNER_KEY      identity of the factories' owner, which is also the
#                  allowlist's admin: it signs the role grant and the
#                  deployer additions (default on testnet:
#                  bwb-testnet-platform)
#   HOT_KEY        address added as deployer (default on testnet: the
#                  address of bwb-testnet-deployer)
#   PAYMENT_ASSET  contract id of the payment asset (default on testnet:
#                  demo-usdc from the manifest)
#
# The allowlist is read from the manifest. The owner's address is also the
# platform address stored in each factory (pauser and upgrader of what it
# creates). OWNER_KEY must be a local identity: this script is for networks
# where one key can sign for the owner. Where the owner is a multisig,
# deploy the factories by hand with scripts/deploy.sh and send the two
# owner steps, the `grant_role` and the three `set_deployer`, through it.
set -euo pipefail

NETWORK="${NETWORK:-testnet}"
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
# shellcheck source=lib/offering.sh
source "$ROOT/scripts/lib/offering.sh"
resolve_source "$NETWORK"
MANIFEST="$ROOT/deployments/$NETWORK.json"
cd "$ROOT"

if [[ "$NETWORK" == testnet ]]; then
  OWNER_KEY="${OWNER_KEY:-bwb-testnet-platform}"
  HOT_KEY="${HOT_KEY:-$(stellar keys address bwb-testnet-deployer)}"
  PAYMENT_ASSET="${PAYMENT_ASSET:-$(jq -r '.contracts["demo-usdc"].contract_id' "$MANIFEST")}"
fi
: "${OWNER_KEY:?OWNER_KEY must be set}" "${HOT_KEY:?HOT_KEY must be set}" "${PAYMENT_ASSET:?PAYMENT_ASSET must be set}"
OWNER="$(stellar keys address "$OWNER_KEY")"
ALLOWLIST="$(jq -r '.contracts["offer-allowlist"].contract_id // empty' "$MANIFEST")"
[[ "$ALLOWLIST" == C* ]] || { echo "no offer-allowlist in $MANIFEST: deploy it first" >&2; exit 1; }

# upload <crate>: builds and uploads, prints the WASM hash.
upload() {
  stellar contract build --package "$1" >/dev/null
  stellar contract upload --wasm "target/wasm32v1-none/release/${1//-/_}.wasm" \
    --network "$NETWORK" --source "$SOURCE" | tail -n1
}

factory_id() { jq -r --arg c "$1" '.contracts[$c].contract_id // empty' "$MANIFEST"; }

# read_fn <contract> <fn> [args...]: a simulated read, unquoted.
read_fn() {
  local id="$1" out; shift
  out="$(stellar contract invoke --network "$NETWORK" --source "$SOURCE" --id "$id" --send=no -- "$@" 2>&1)" \
    || { echo "read failed: $*" >&2; echo "$out" >&2; exit 1; }
  out="$(printf '%s\n' "$out" | tail -n1)"
  printf '%s\n' "${out//\"/}"
}

echo ">> uploading the WASMs the factories deploy"
TOKEN_HASH="$(upload offer-token)"
SALE_HASH="$(upload offer-sale)"
DISTRIBUTOR_HASH="$(upload offer-distributor)"
HOLDINGS_HASH="$(upload offer-holdings-distributor)"
echo "   token $TOKEN_HASH"
echo "   sale $SALE_HASH"
echo "   distributor $DISTRIBUTOR_HASH"
echo "   holdings distributor $HOLDINGS_HASH"

# deploy <crate> <constructor args...>: unless the manifest has it.
deploy() {
  local crate="$1"; shift
  if [[ -n "$(factory_id "$crate")" ]]; then
    echo ">> $crate is already deployed at $(factory_id "$crate")"
    return
  fi
  NETWORK="$NETWORK" SOURCE="$SOURCE" scripts/deploy.sh "$crate" -- "$@"
}

deploy offer-factory --owner "$OWNER" \
  --config "{\"allowlist\":\"$ALLOWLIST\",\"payment_asset\":\"$PAYMENT_ASSET\",\"platform\":\"$OWNER\"}" \
  --wasm_hashes "{\"token\":\"$TOKEN_HASH\",\"sale\":\"$SALE_HASH\"}"
deploy offer-distributor-factory --owner "$OWNER" --platform "$OWNER" --wasm_hash "$DISTRIBUTOR_HASH"
deploy offer-holdings-distributor-factory --owner "$OWNER" \
  --config "{\"payment_asset\":\"$PAYMENT_ASSET\",\"platform\":\"$OWNER\"}" \
  --wasm_hash "$HOLDINGS_HASH"

OFFER_FACTORY="$(factory_id offer-factory)"

# same_hash <crate> <name> <built hash>: warns when the factory stores another.
same_hash() {
  local stored
  stored="$(read_fn "$(factory_id "$1")" wasm_hash --name "$2")"
  [[ "$stored" == "$3" ]] \
    || echo "warning: $1 deploys $2 $stored, this run built $3; the owner changes it with set_wasm_hash" >&2
}
same_hash offer-factory token "$TOKEN_HASH"
same_hash offer-factory sale "$SALE_HASH"
same_hash offer-distributor-factory distributor "$DISTRIBUTOR_HASH"
same_hash offer-holdings-distributor-factory distributor "$HOLDINGS_HASH"

# owner_call <contract> <fn> [args...]: signed by the owner.
owner_call() {
  local id="$1"; shift
  echo "   stellar contract invoke --network $NETWORK --source $OWNER_KEY --id $id -- $*"
  stellar contract invoke --network "$NETWORK" --source "$OWNER_KEY" --id "$id" -- "$@" >/dev/null 2>&1 \
    || { echo "the call failed; run it by hand to see why" >&2; exit 1; }
}

echo ">> the allowlist's admin makes the offer factory an allocator"
if [[ "$(read_fn "$ALLOWLIST" has_role --account "$OFFER_FACTORY" --role allocator)" == null ]]; then
  owner_call "$ALLOWLIST" grant_role --account "$OFFER_FACTORY" --role allocator --caller "$OWNER"
else
  echo "   already an allocator"
fi

echo ">> the owner adds $HOT_KEY as deployer on each factory"
for crate in offer-factory offer-distributor-factory offer-holdings-distributor-factory; do
  id="$(factory_id "$crate")"
  if [[ "$(read_fn "$id" is_deployer --account "$HOT_KEY")" == true ]]; then
    echo "   $crate: already a deployer"
  else
    owner_call "$id" set_deployer --account "$HOT_KEY" --allowed true
  fi
done

echo
echo "factories ready on $NETWORK"
for crate in offer-factory offer-distributor-factory offer-holdings-distributor-factory; do
  echo "  $crate: $(factory_id "$crate")"
done
