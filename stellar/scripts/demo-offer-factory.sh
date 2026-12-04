#!/usr/bin/env bash
# Create an offering through the factories on testnet and leave a public
# trail: each step is a transaction, successful or rejected, with its
# explorer link. It doubles as an integration test of the three factories
# beside the real allowlist and payment asset.
#
#   scripts/demo-offer-factory.sh [offering-id]
#
# The offering id defaults to l8-demo-<UTC time>, so every run creates a new
# offering. The run walks: a stranger refused a creation, the hot key
# creating the token and the sale in one transaction, the result read back
# (supply on the sale, sale Active, `sale` role held), the same call sent
# again and refused, an investor buying from the new sale, then a push
# distributor and a holdings distributor created through their factories.
# Each contract is recorded in deployments/testnet.json as it is created.
#
# Salts follow scripts/lib/offering.sh: sha256("bwb:<offering-id>:<role>"),
# with the role `offer` for the token and sale together.
#
# Identities (stellar keys): bwb-testnet-deployer (the hot key: a deployer
# on the factories and an allocator on the allowlist), bwb-testnet-treasury
# (the offering's treasury), bwb-testnet-issuer (owner of the holdings
# distributor), bwb-testnet-investor-a (buys, and plays the stranger).
# Testnet only: every command passes --network testnet. The factories come
# from scripts/deploy-factories.sh.
set -euo pipefail

NETWORK=testnet
EXPLORER="https://stellar.expert/explorer/testnet"
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
MANIFEST="$ROOT/deployments/testnet.json"
# shellcheck source=lib/offering.sh
source "$ROOT/scripts/lib/offering.sh"

OFFERING="${1:-l8-demo-$(date -u +%Y%m%d%H%M%S)}"
require_offering_id "$OFFERING"

contract() { jq -r --arg c "$1" '.contracts[$c].contract_id // empty' "$MANIFEST"; }
OFFER_FACTORY="$(contract offer-factory)"
DIST_FACTORY="$(contract offer-distributor-factory)"
HOLD_FACTORY="$(contract offer-holdings-distributor-factory)"
ALLOWLIST="$(contract offer-allowlist)"
USDC="$(contract demo-usdc)"
for id in "$OFFER_FACTORY" "$DIST_FACTORY" "$HOLD_FACTORY"; do
  [[ "$id" == C* ]] || { echo "the factories are not in $MANIFEST: run scripts/deploy-factories.sh" >&2; exit 1; }
done
OFFER_FACTORY_WASM="$(jq -r '.contracts["offer-factory"].wasm_hash' "$MANIFEST")"

HOT_KEY="$(stellar keys address bwb-testnet-deployer)"
TREASURY="$(stellar keys address bwb-testnet-treasury)"
ISSUER="$(stellar keys address bwb-testnet-issuer)"
PLATFORM="$(stellar keys address bwb-testnet-platform)"
INV_A="$(stellar keys address bwb-testnet-investor-a)"

SUPPLY=1000
PRICE=100000000   # 10 USDC per token, in stroops
METADATA="{\"name\":\"BWB L8 Demo\",\"symbol\":\"BWBL8\",\"offer_uri\":\"ipfs://bwb-$OFFERING\"}"
CONFIG="{\"price\":\"$PRICE\",\"cooling_off_secs\":86400,\"min_success_percent\":75}"
OFFER_SALT="$(offering_salt "$OFFERING" offer)"

step() { printf '\n### %s\n' "$*"; }

# invoke_ok <contract> <source> <fn> [args...]: a call that must succeed.
# Prints its link and events, and sets TX to its hash and RESULT to the
# value returned.
invoke_ok() {
  local id="$1" source="$2"; shift 2
  local out
  out="$(stellar contract invoke --network "$NETWORK" --source "$source" --id "$id" -- "$@" 2>&1)" \
    || { echo "$out" >&2; exit 1; }
  TX="$(grep -o "$EXPLORER/tx/[0-9a-f]*" <<<"$out" | head -n1)"
  TX="${TX##*/}"
  RESULT="$(printf '%s\n' "$out" | tail -n1)"
  echo "tx: $EXPLORER/tx/$TX"
  grep -o 'Event: .*' <<<"$out" || true
}

# read_fn <contract> <fn> [args...]: a simulated read. Sets READ to the
# value, unquoted. A failed read stops the script with the CLI's error.
read_fn() {
  local id="$1"; shift
  local out
  out="$(stellar contract invoke --network "$NETWORK" --source bwb-testnet-deployer --id "$id" --send=no -- "$@" 2>&1)" \
    || { echo "read failed: $*" >&2; echo "$out" >&2; exit 1; }
  READ="$(printf '%s\n' "$out" | tail -n1)"
  READ="${READ//\"/}"
}

# expect <what> <actual> <expected>: stops unless they are equal.
expect() {
  [[ "$2" == "$3" ]] || { echo "$1 is $2, expected $3" >&2; exit 1; }
  echo "$1: $2"
}

# create_offer_args <caller>: sets ARGS to the creation, as that caller.
create_offer_args() {
  ARGS=(create_offer --salt "$OFFER_SALT" --treasury "$TREASURY" --metadata "$METADATA"
    --supply "$SUPPLY" --config "$CONFIG" --caller "$1")
}

# record <role> <contract> <factory> <tx> <salt>: writes one contract of the
# offering to the manifest, right after the step that created it, so a run
# that stops later leaves no contract unrecorded.
record() {
  python3 - "$MANIFEST" "$OFFERING" "$EXPLORER" "$@" <<'PY'
import json, sys
path, offering, explorer, role, cid, factory, tx, salt = sys.argv[1:]
m = json.load(open(path))
m.setdefault("offerings", {}).setdefault(offering, {})[role] = {
    "status": "deployed",
    "crate": "offer-" + role.replace("_", "-"),
    "contract_id": cid,
    "created_by": factory,
    "factory_salt": salt,
    "create_tx": tx,
    "explorer": {"contract": f"{explorer}/contract/{cid}", "tx": f"{explorer}/tx/{tx}"},
}
json.dump(m, open(path, "w"), indent=2)
open(path, "a").write("\n")
PY
}

echo "offering $OFFERING, offer factory $OFFER_FACTORY ($EXPLORER/contract/$OFFER_FACTORY)"
read_fn "$OFFER_FACTORY" offer_addresses --salt "$OFFER_SALT"
TOKEN="$(sed -E 's/^\[([A-Z0-9]+),([A-Z0-9]+)\]$/\1/' <<<"$READ")"
SALE="$(sed -E 's/^\[([A-Z0-9]+),([A-Z0-9]+)\]$/\2/' <<<"$READ")"
[[ "$TOKEN" == C* && "$SALE" == C* ]] || { echo "could not read the offering's addresses: $READ" >&2; exit 1; }
echo "addresses the salt gives: token $TOKEN, sale $SALE"

step "1. A stranger, not a deployer, tries to create the offering (6500 NotDeployer)"
create_offer_args "$INV_A"
hash="$(stellar contract invoke --network "$NETWORK" --source bwb-testnet-investor-a --id "$OFFER_FACTORY" --build-only -- "${ARGS[@]}" \
  | python3 "$ROOT/scripts/lib/send_rejected.py" --network "$NETWORK" --source bwb-testnet-investor-a \
    --wasm-hash "$OFFER_FACTORY_WASM" --expect 6500)"
echo "tx: $EXPLORER/tx/$hash"
echo "rejected on chain with Error(Contract, #6500)"

step "2. The hot key creates the token and the sale in one transaction"
create_offer_args "$HOT_KEY"
invoke_ok "$OFFER_FACTORY" bwb-testnet-deployer "${ARGS[@]}"
expect "returned" "${RESULT//\"/}" "[$TOKEN,$SALE]"
record token "$TOKEN" "$OFFER_FACTORY" "$TX" "$OFFER_SALT"
record sale "$SALE" "$OFFER_FACTORY" "$TX" "$OFFER_SALT"

step "3. The offering as the call left it"
read_fn "$TOKEN" total_supply;               expect "token supply" "$READ" "$SUPPLY"
read_fn "$TOKEN" balance --account "$SALE";  expect "the sale's quotas" "$READ" "$SUPPLY"
read_fn "$TOKEN" admin;                      expect "token admin" "$READ" "$TREASURY"
read_fn "$TOKEN" upgrader;                   expect "token upgrader" "$READ" "$PLATFORM"
read_fn "$SALE" state;                       expect "sale state" "$READ" "Active"
read_fn "$SALE" powers
[[ "$READ" == *"owner:$TREASURY"* && "$READ" == *"pauser:$PLATFORM"* ]] \
  || { echo "the sale's powers are not the treasury and the platform: $READ" >&2; exit 1; }
echo "sale powers: $READ"
read_fn "$ALLOWLIST" has_role --account "$SALE" --role sale
[[ "$READ" != null ]] || { echo "the sale does not hold the sale role" >&2; exit 1; }
echo "the sale holds the allowlist's sale role"

step "4. The same call again: the salt is used, the simulation refuses it and nothing is sent"
if out="$(stellar contract invoke --network "$NETWORK" --source bwb-testnet-deployer --id "$OFFER_FACTORY" --send=no -- "${ARGS[@]}" 2>&1)"; then
  echo "the second creation was accepted: $out" >&2; exit 1
fi
grep -m1 -o 'Error([A-Za-z]*, [A-Za-z#0-9]*)' <<<"$out" || echo "refused"

step "5. Investor A is allowed 1,000 USDC and buys 10 tokens from the new sale"
invoke_ok "$ALLOWLIST" bwb-testnet-deployer set_allocations \
  --entries "[{\"investor\":\"$INV_A\",\"max\":\"10000000000\",\"enabled\":true}]" --caller "$HOT_KEY"
invoke_ok "$SALE" bwb-testnet-investor-a buy --investor "$INV_A" --amount $((10 * PRICE))
read_fn "$SALE" accounting
echo "sale accounting: $READ"
[[ "$READ" == *"sold_tokens:10"* ]] || { echo "the purchase is not in the accounting" >&2; exit 1; }

step "6. The hot key creates the offering's push distributor"
DIST_SALT="$(offering_salt "$OFFERING" distributor)"
invoke_ok "$DIST_FACTORY" bwb-testnet-deployer create --salt "$DIST_SALT" --owner "$TREASURY" --caller "$HOT_KEY"
DISTRIBUTOR="${RESULT//\"/}"
record distributor "$DISTRIBUTOR" "$DIST_FACTORY" "$TX" "$DIST_SALT"
read_fn "$DISTRIBUTOR" powers
[[ "$READ" == *"owner:$TREASURY"* && "$READ" == *"upgrader:$PLATFORM"* ]] \
  || { echo "the distributor's powers are wrong: $READ" >&2; exit 1; }
echo "distributor $DISTRIBUTOR, powers: $READ"

step "7. The hot key creates the offering's holdings distributor, owned by the issuer"
HOLD_SALT="$(offering_salt "$OFFERING" holdings_distributor)"
invoke_ok "$HOLD_FACTORY" bwb-testnet-deployer create --salt "$HOLD_SALT" --owner "$ISSUER" --token "$TOKEN" --caller "$HOT_KEY"
HOLDINGS="${RESULT//\"/}"
record holdings_distributor "$HOLDINGS" "$HOLD_FACTORY" "$TX" "$HOLD_SALT"
read_fn "$HOLDINGS" contracts
[[ "$READ" == *"token:$TOKEN"* && "$READ" == *"payment_asset:$USDC"* ]] \
  || { echo "the holdings distributor's contracts are wrong: $READ" >&2; exit 1; }
read_fn "$HOLDINGS" powers
[[ "$READ" == *"owner:$ISSUER"* ]] || { echo "the holdings distributor's owner is wrong: $READ" >&2; exit 1; }
echo "holdings distributor $HOLDINGS, powers: $READ"

echo
echo "offering $OFFERING created through the factories and recorded in $MANIFEST"
echo "  token:                $EXPLORER/contract/$TOKEN"
echo "  sale:                 $EXPLORER/contract/$SALE"
echo "  distributor:          $EXPLORER/contract/$DISTRIBUTOR"
echo "  holdings distributor: $EXPLORER/contract/$HOLDINGS"
