#!/usr/bin/env bash
# Create a DeFindex vault with one fixed-rate strategy for a token we control,
# and record it in deployments/<network>.json. This is the yield vault the SDK
# yield module points at (X2, SCF D6).
#
#   scripts/defindex-vault.sh [--dry-run]
#
# Steps, each one transaction:
#   1. Token. TOKEN names an existing token contract. Without it, TOKEN_CODE
#      is issued by ISSUER as a classic asset: its Stellar Asset Contract is
#      deployed, FUNDER opens a trustline and ISSUER mints to FUNDER the
#      deposit plus the reward.
#   2. Strategy wasm. FIXED_APR_WASM_HASH if it is installed on the network,
#      otherwise FIXED_APR_WASM, a file built from DeFindex's
#      strategies/fixed_apr (defindex-io/stellar-contracts), is uploaded.
#   3. Strategy. DeFindex's fixed_apr strategy is deployed for the token at
#      APR_BPS. It pays yield out of its own token balance.
#   4. Reward. FUNDER transfers REWARD_AMOUNT of the token to the strategy.
#   5. Vault. The DeFindex factory creates the vault with the strategy, the
#      four roles and FUNDER's first deposit of DEPOSIT_AMOUNT.
#   6. Allocation. MANAGER invests the first deposit into the strategy.
#
# The fixed_apr strategy credits yield only when someone calls its
# `harvest(from)` (no authorization needed); the vault's value per share
# rises after each harvest.
#
# Environment (testnet defaults in brackets; outside testnet every value
# without a default must be set):
#   NETWORK              stellar CLI network name, also the manifest's name [testnet]
#   RPC_URL, NETWORK_PASSPHRASE
#                        use this RPC instead of the CLI's config for NETWORK
#   SOURCE               identity that deploys and pays fees [bwb-testnet-deployer]
#   FUNDER               identity that pays the first deposit and the reward [SOURCE]
#   APR_BPS              yearly rate of the strategy in basis points (800 = 8%) (required)
#   FIXED_APR_WASM_HASH  installed fixed_apr wasm hash, or
#   FIXED_APR_WASM       path to a fixed_apr wasm to upload
#                        [contracts/defindex-flow/wasm/fixed_apr_strategy.wasm, built from source]
#   TOKEN                existing token contract (C...), or
#   TOKEN_CODE           asset code to issue as the test token (one is required)
#   ISSUER               identity that issues TOKEN_CODE [bwb-testnet-issuer]
#   DEPOSIT_AMOUNT       first deposit, smallest unit, above 1000 [10000000]
#   REWARD_AMOUNT        tokens funded into the strategy for yield [1000000000]
#   FACTORY              DeFindex factory [CDSCWE4G...O4A32]
#   SOROSWAP_ROUTER      router the vault stores, unused here [CCJUD55A...E7BRD]
#   MANAGER              identity holding the manager role; signs step 6 [SOURCE]
#   EMERGENCY_MANAGER, FEE_RECEIVER, REBALANCE_MANAGER
#                        identity names or G addresses for the other roles [SOURCE]
#   VAULT_FEE_BPS        vault performance fee in basis points [0]
#   VAULT_NAME, VAULT_SYMBOL
#                        vault share token metadata [BWB Yield Vault, BWBYV]
#   UPGRADABLE           whether the manager may upgrade the vault [false]
#
# --dry-run checks the configuration and prints every command without
# calling the network or writing the manifest.
#
# A rerun creates a new strategy and a new vault and overwrites their entries
# in the manifest (the testnet reset case). Run it once per network.
set -euo pipefail

usage() {
  sed -n '2,/^set -euo/p' "${BASH_SOURCE[0]}" | sed '$d' | sed 's/^# \{0,1\}//'
}
usage_line() { echo "usage: scripts/defindex-vault.sh [--dry-run] (configuration in the environment; --help)"; }
die() { echo "$*" >&2; exit 1; }

DRY_RUN=0
for arg in "$@"; do
  case "$arg" in
    --dry-run) DRY_RUN=1 ;;
    -h|--help) usage_line; echo; usage; exit 0 ;;
    *) usage_line >&2; die "unknown argument: $arg" ;;
  esac
done

TESTNET_FACTORY=CDSCWE4GLNBYYTES2OCYDFQA2LLY4RBIAX6ZI32VSUXD7GO6HRPO4A32
TESTNET_SOROSWAP_ROUTER=CCJUD55AG6W5HAI5LRVNKAE5WDP5XGZBUDS5WNTIVDU7O264UZZE7BRD
MINIMUM_LIQUIDITY=1000 # shares the vault locks on its first deposit

NETWORK="${NETWORK:-testnet}"
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
# shellcheck source=lib/offering.sh
source "$ROOT/scripts/lib/offering.sh"
if [[ "$NETWORK" == testnet ]]; then
  FACTORY="${FACTORY:-$TESTNET_FACTORY}"
  SOROSWAP_ROUTER="${SOROSWAP_ROUTER:-$TESTNET_SOROSWAP_ROUTER}"
  ISSUER="${ISSUER:-bwb-testnet-issuer}"
fi
: "${FACTORY:?FACTORY must be set for $NETWORK (no default outside testnet)}"
: "${SOROSWAP_ROUTER:?SOROSWAP_ROUTER must be set for $NETWORK (no default outside testnet)}"
resolve_source "$NETWORK"
FUNDER="${FUNDER:-$SOURCE}"
MANAGER="${MANAGER:-$SOURCE}"
EMERGENCY_MANAGER="${EMERGENCY_MANAGER:-$SOURCE}"
FEE_RECEIVER="${FEE_RECEIVER:-$SOURCE}"
REBALANCE_MANAGER="${REBALANCE_MANAGER:-$SOURCE}"
DEPOSIT_AMOUNT="${DEPOSIT_AMOUNT:-10000000}"
REWARD_AMOUNT="${REWARD_AMOUNT:-1000000000}"
VAULT_FEE_BPS="${VAULT_FEE_BPS:-0}"
VAULT_NAME="${VAULT_NAME:-BWB Yield Vault}"
VAULT_SYMBOL="${VAULT_SYMBOL:-BWBYV}"
UPGRADABLE="${UPGRADABLE:-false}"
TOKEN="${TOKEN:-}"
TOKEN_CODE="${TOKEN_CODE:-}"
FIXED_APR_WASM_HASH="${FIXED_APR_WASM_HASH:-}"
FIXED_APR_WASM="${FIXED_APR_WASM:-$ROOT/contracts/defindex-flow/wasm/fixed_apr_strategy.wasm}"

is_uint() { [[ "$1" =~ ^[0-9]+$ ]]; }
is_contract() { [[ "$1" =~ ^C[A-Z2-7]{55}$ ]]; }

[[ -n "${APR_BPS:-}" ]] || die "APR_BPS is required: the strategy's yearly rate in basis points (800 = 8%)"
is_uint "$APR_BPS" && ((APR_BPS <= 4294967295)) || die "APR_BPS must be a whole number of basis points (got '$APR_BPS')"
is_uint "$DEPOSIT_AMOUNT" && ((DEPOSIT_AMOUNT > MINIMUM_LIQUIDITY)) \
  || die "DEPOSIT_AMOUNT must be an integer above $MINIMUM_LIQUIDITY, the shares the vault locks (got '$DEPOSIT_AMOUNT')"
is_uint "$REWARD_AMOUNT" || die "REWARD_AMOUNT must be an integer (got '$REWARD_AMOUNT')"
is_uint "$VAULT_FEE_BPS" && ((VAULT_FEE_BPS <= 10000)) || die "VAULT_FEE_BPS must be 0 to 10000 (got '$VAULT_FEE_BPS')"
[[ "$UPGRADABLE" == true || "$UPGRADABLE" == false ]] || die "UPGRADABLE must be true or false"
is_contract "$FACTORY" || die "FACTORY must be a contract address (got '$FACTORY')"
is_contract "$SOROSWAP_ROUTER" || die "SOROSWAP_ROUTER must be a contract address (got '$SOROSWAP_ROUTER')"

if [[ -n "$FIXED_APR_WASM_HASH" ]]; then
  [[ "$FIXED_APR_WASM_HASH" =~ ^[0-9a-f]{64}$ ]] || die "FIXED_APR_WASM_HASH must be 64 hex characters"
elif [[ -n "$FIXED_APR_WASM" ]]; then
  [[ -f "$FIXED_APR_WASM" ]] || die "FIXED_APR_WASM: no such file: $FIXED_APR_WASM"
else
  die "set FIXED_APR_WASM_HASH (installed on $NETWORK) or FIXED_APR_WASM (a wasm built from DeFindex's strategies/fixed_apr)"
fi

if [[ -n "$TOKEN" ]]; then
  is_contract "$TOKEN" || die "TOKEN must be a token contract address C... (got '$TOKEN')"
elif [[ -n "$TOKEN_CODE" ]]; then
  [[ "$TOKEN_CODE" =~ ^[A-Za-z0-9]{1,12}$ ]] || die "TOKEN_CODE must be 1 to 12 letters or digits"
  : "${ISSUER:?ISSUER must be set to issue $TOKEN_CODE on $NETWORK}"
else
  die "set TOKEN (an existing token contract) or TOKEN_CODE (issue a test token)"
fi

if [[ -n "${RPC_URL:-}" ]]; then
  : "${NETWORK_PASSPHRASE:?NETWORK_PASSPHRASE is required with RPC_URL}"
  NET=(--rpc-url "$RPC_URL" --network-passphrase "$NETWORK_PASSPHRASE")
else
  NET=(--network "$NETWORK")
fi
EXPLORER="$(network_explorer "$NETWORK")"

MANIFEST="$ROOT/deployments/$NETWORK.json"
ERR="$(mktemp)"
trap 'rm -f "$ERR"' EXIT

# addr <identity or G address> -> G address. In a dry run, identities stay
# as <name> so the keystore is not needed.
addr() {
  if [[ "$1" =~ ^G[A-Z2-7]{55}$ ]]; then
    echo "$1"
  elif ((DRY_RUN)); then
    echo "<$1>"
  else
    stellar keys address "$1"
  fi
}

# send <placeholder> <command...>: runs a CLI command and stops on failure
# with what the CLI said. Sets RESULT to its last line of output, quotes
# stripped, and TX to its transaction hash when it printed one. A dry run
# prints the command and sets RESULT to the placeholder.
RESULT=""
TX=""
send() {
  local placeholder="$1"; shift
  echo "  \$ $*"
  if ((DRY_RUN)); then
    RESULT="$placeholder"
    TX="<tx>"
    return
  fi
  local out
  if ! out="$("$@" 2>"$ERR")"; then
    echo "command failed: $*" >&2
    cat "$ERR" >&2
    exit 1
  fi
  RESULT="$(printf '%s\n' "$out" | tail -n1 | tr -d '"')"
  TX="$(grep -iE 'transaction hash|/tx/' "$ERR" | grep -oE '[0-9a-f]{64}' | head -n1 || true)"
}

step() { printf '\n>> %s\n' "$*"; }

SOURCE_ADDR="$(addr "$SOURCE")"
FUNDER_ADDR="$(addr "$FUNDER")"
MANAGER_ADDR="$(addr "$MANAGER")"
ROLES="$(printf '{"0":"%s","1":"%s","2":"%s","3":"%s"}' \
  "$(addr "$EMERGENCY_MANAGER")" "$(addr "$FEE_RECEIVER")" "$MANAGER_ADDR" "$(addr "$REBALANCE_MANAGER")")"
((DRY_RUN)) && echo "dry run on $NETWORK: commands are printed, not sent"

ASSET=""
ISSUE_TXS=()
if [[ -z "$TOKEN" ]]; then
  ISSUER_ADDR="$(addr "$ISSUER")"
  ASSET="$TOKEN_CODE:$ISSUER_ADDR"
  step "issuing $ASSET"
  send "<token>" stellar contract id asset --asset "$ASSET" "${NET[@]}"
  TOKEN="$RESULT"
  if ((!DRY_RUN)) && stellar contract invoke "${NET[@]}" --source "$SOURCE" --id "$TOKEN" --send=no -- decimals >/dev/null 2>&1; then
    echo "  asset contract $TOKEN exists"
  else
    send "$TOKEN" stellar contract asset deploy --asset "$ASSET" --source "$SOURCE" "${NET[@]}"
    ISSUE_TXS+=("$TX")
  fi
  if [[ "$FUNDER_ADDR" != "$ISSUER_ADDR" ]]; then
    send "" stellar tx new change-trust --line "$ASSET" --source "$FUNDER" "${NET[@]}"
    send "" stellar contract invoke "${NET[@]}" --source "$ISSUER" --id "$TOKEN" -- \
      mint --to "$FUNDER_ADDR" --amount "$((DEPOSIT_AMOUNT + REWARD_AMOUNT))"
    ISSUE_TXS+=("$TX")
  fi
fi
echo "  token: $TOKEN"

WASM_HASH="$FIXED_APR_WASM_HASH"
if [[ -z "$WASM_HASH" ]]; then
  step "uploading the fixed_apr strategy wasm"
  send "<wasm-hash>" stellar contract upload --wasm "$FIXED_APR_WASM" --source "$SOURCE" "${NET[@]}"
  WASM_HASH="$RESULT"
fi

step "deploying the fixed_apr strategy at $APR_BPS bps"
INIT_ARGS="[{\"u32\":$APR_BPS}]"
send "<strategy>" stellar contract deploy --wasm-hash "$WASM_HASH" --source "$SOURCE" "${NET[@]}" -- \
  --asset "$TOKEN" --init_args "$INIT_ARGS"
STRATEGY="$RESULT"
STRATEGY_TX="$TX"

step "funding the strategy with $REWARD_AMOUNT for yield"
send "" stellar contract invoke "${NET[@]}" --source "$FUNDER" --id "$TOKEN" -- \
  transfer --from "$FUNDER_ADDR" --to "$STRATEGY" --amount "$REWARD_AMOUNT"
FUND_TX="$TX"

step "creating the vault through the factory, first deposit $DEPOSIT_AMOUNT"
ASSETS="$(printf '[{"address":"%s","strategies":[{"address":"%s","name":"fixed_apr","paused":false}]}]' "$TOKEN" "$STRATEGY")"
NAME_SYMBOL="$(python3 -c 'import json, sys; print(json.dumps({"name": sys.argv[1], "symbol": sys.argv[2]}))' "$VAULT_NAME" "$VAULT_SYMBOL")"
send "<vault>" stellar contract invoke "${NET[@]}" --source "$FUNDER" --id "$FACTORY" -- \
  create_defindex_vault_deposit --caller "$FUNDER_ADDR" --roles "$ROLES" --vault_fee "$VAULT_FEE_BPS" \
  --assets "$ASSETS" --soroswap_router "$SOROSWAP_ROUTER" --name_symbol "$NAME_SYMBOL" \
  --upgradable "$UPGRADABLE" --amounts "[\"$DEPOSIT_AMOUNT\"]"
VAULT="$RESULT"
VAULT_TX="$TX"
is_contract "$VAULT" || ((DRY_RUN)) || die "the factory returned '$VAULT', not a vault address"
# One time for the run, recorded as the strategy's deployed_at and the
# vault's created_at: both were sent in the last few seconds.
CREATED_AT="$(date -u +%Y-%m-%dT%H:%M:%SZ)"

step "investing the first deposit into the strategy"
send "" stellar contract invoke "${NET[@]}" --source "$MANAGER" --id "$VAULT" -- \
  rebalance --caller "$MANAGER_ADDR" --instructions "[{\"Invest\":[\"$STRATEGY\",\"$DEPOSIT_AMOUNT\"]}]"
INVEST_TX="$TX"

if ((DRY_RUN)); then
  printf '\nwould record the token, strategy and vault in %s\n' "$MANIFEST"
  echo "dry run: nothing was sent"
  exit 0
fi

step "writing $MANIFEST"
PASSPHRASE="${NETWORK_PASSPHRASE:-$(stellar network ls --long 2>/dev/null | awk -v n="$NETWORK" '/^Name: /{found=($2==n)} found && /^Network passphrase: /{sub(/^Network passphrase: /,"");print;exit}')}"
python3 - "$MANIFEST" "$NETWORK" "$PASSPHRASE" "$EXPLORER" "$TOKEN" "$ASSET" "${ISSUE_TXS[*]:-}" \
  "$STRATEGY" "$WASM_HASH" "$STRATEGY_TX" "$SOURCE_ADDR" "$CREATED_AT" "$INIT_ARGS" "$APR_BPS" \
  "$REWARD_AMOUNT" "$FUNDER_ADDR" "$FUND_TX" "$VAULT" "$FACTORY" "$VAULT_TX" "$ROLES" \
  "$VAULT_FEE_BPS" "$UPGRADABLE" "$DEPOSIT_AMOUNT" "$INVEST_TX" <<'PY'
import json, os, sys
(path, network, passphrase, explorer, token_id, asset, issue_txs, strategy, wasm_hash, strategy_tx,
 deployer, created_at, init_args, apr_bps, reward_amount, funder, fund_tx, vault, factory, vault_tx,
 roles, vault_fee_bps, upgradable, deposit_amount, invest_tx) = sys.argv[1:]
def links(cid, tx=None):
    if not explorer:
        return {}
    l = {"contract": f"{explorer}/contract/{cid}"}
    if tx:
        l["tx"] = f"{explorer}/tx/{tx}"
    return {"explorer": l}
m = json.load(open(path)) if os.path.exists(path) else {}
m.setdefault("network", network)
if passphrase:
    m.setdefault("passphrase", passphrase)
c = m.setdefault("contracts", {})
token = {"what": "Token of the DeFindex yield vault (X2).", "contract_id": token_id}
if asset:
    token.update({
        "what": "Test token of the DeFindex yield vault (X2): a Stellar Asset Contract issued by us. Not a real asset.",
        "asset": asset,
        "issue_txs": issue_txs.split(),
    })
c["yield-token"] = {**token, **links(token_id)}
c["defindex-fixed-apr-strategy"] = {
    "what": "DeFindex fixed_apr strategy (defindex-io/stellar-contracts, strategies/fixed_apr); pays yield from tokens we fund.",
    "contract_id": strategy,
    "wasm_hash": wasm_hash,
    "deploy_tx": strategy_tx,
    "deployer": deployer,
    "deployed_at": created_at,
    "constructor_args": ["--asset", token_id, "--init_args", init_args],
    "apr_bps": int(apr_bps),
    "reward_funded": {"amount": reward_amount, "from": funder, "tx": fund_tx},
    **links(strategy, strategy_tx),
}
c["defindex-vault"] = {
    "what": "DeFindex vault over the yield token with the fixed_apr strategy, created through the DeFindex factory.",
    "contract_id": vault,
    "factory": factory,
    "create_tx": vault_tx,
    "created_at": created_at,
    "roles": json.loads(roles),
    "vault_fee_bps": int(vault_fee_bps),
    "upgradable": upgradable == "true",
    "first_deposit": {"amount": deposit_amount, "from": funder},
    "invest_tx": invest_tx,
    **links(vault, vault_tx),
}
json.dump(m, open(path, "w"), indent=2)
open(path, "a").write("\n")
PY

echo
echo "DeFindex vault on $NETWORK"
echo "  token:    $TOKEN"
echo "  strategy: $STRATEGY ($APR_BPS bps)"
echo "  vault:    $VAULT"
[[ -n "$EXPLORER" ]] && echo "  $EXPLORER/contract/$VAULT"
exit 0
