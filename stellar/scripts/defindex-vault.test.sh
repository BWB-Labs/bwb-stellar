#!/usr/bin/env bash
# Checks scripts/defindex-vault.sh without a network: its help, its refusals
# and the plan it prints with --dry-run. A stub `stellar` on PATH fails and
# records any call, so a dry run that touched the CLI is caught.
#
#   scripts/defindex-vault.test.sh
set -uo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SCRIPT="$ROOT/scripts/defindex-vault.sh"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

mkdir -p "$TMP/bin"
cat >"$TMP/bin/stellar" <<'SH'
#!/usr/bin/env bash
echo "stellar $*" >>"$STELLAR_CALLS"
exit 1
SH
chmod +x "$TMP/bin/stellar"
export STELLAR_CALLS="$TMP/calls"

FAILED=0
OUT=""
STATUS=0

# run [VAR=value ...] -- [script args...]: runs the script in a clean
# environment (no inherited config) and keeps its output and exit status.
run() {
  local envs=()
  while (($#)) && [[ "$1" != -- ]]; do envs+=("$1"); shift; done
  shift
  : >"$STELLAR_CALLS"
  OUT="$(env -i PATH="$TMP/bin:/usr/bin:/bin" HOME="$TMP" STELLAR_CALLS="$STELLAR_CALLS" \
    ${envs[@]+"${envs[@]}"} bash "$SCRIPT" "$@" 2>&1)"
  STATUS=$?
}

fail() { echo "FAIL: $CASE: $*"; echo "$OUT" | sed 's/^/    /'; FAILED=1; }
expect_status() { [[ "$STATUS" == "$1" ]] || fail "exit $STATUS, expected $1"; }
expect_failure() { [[ "$STATUS" != 0 ]] || fail "exit 0, expected a failure"; }
expect_out() { grep -qF -- "$1" <<<"$OUT" || fail "output lacks '$1'"; }
expect_no_out() { ! grep -qF -- "$1" <<<"$OUT" || fail "output has '$1'"; }
expect_no_cli() { [[ ! -s "$STELLAR_CALLS" ]] || fail "called the CLI: $(cat "$STELLAR_CALLS")"; }

TOKEN=CCW4PRV5CXNVX3NBPXL5GJ4AEGRNCGQAE3TYBXXK3E6E3HPR3DTXNJGY
HASH=5b217a65a277b95bc28d74f1c0006b5672de93bc365121ff20712c963ab95131
BASE=(APR_BPS=800 FIXED_APR_WASM_HASH="$HASH" TOKEN="$TOKEN")

CASE="help"
run -- --help
expect_status 0
expect_out "usage: scripts/defindex-vault.sh"
expect_out "APR_BPS"
expect_no_cli

# refuses <case> <needle> [VAR=value ...] [-- script args]: a dry run with
# that environment (and those arguments first) fails and says <needle>.
refuses() {
  CASE="$1"
  local needle="$2"
  shift 2
  run "$@" -- --dry-run
  expect_failure
  expect_out "$needle"
}

refuses "APR_BPS is required" "APR_BPS" FIXED_APR_WASM_HASH="$HASH" TOKEN="$TOKEN"
refuses "APR_BPS must be a whole number of basis points" "APR_BPS" APR_BPS=8.5 FIXED_APR_WASM_HASH="$HASH" TOKEN="$TOKEN"
refuses "a missing strategy wasm file is refused" "FIXED_APR_WASM" APR_BPS=800 FIXED_APR_WASM="$TMP/missing.wasm" TOKEN="$TOKEN"
refuses "a token or a code to issue one is required" "TOKEN_CODE" APR_BPS=800 FIXED_APR_WASM_HASH="$HASH"
refuses "TOKEN must be a contract address" "TOKEN" APR_BPS=800 FIXED_APR_WASM_HASH="$HASH" TOKEN=GABC
refuses "the deposit must exceed the vault's minimum liquidity" "DEPOSIT_AMOUNT" "${BASE[@]}" DEPOSIT_AMOUNT=1000
refuses "no testnet defaults on another network" "FACTORY" "${BASE[@]}" NETWORK=mainnet SOURCE=someone
refuses "no default identity on another network" "SOURCE must be set" "${BASE[@]}" NETWORK=mainnet FACTORY="$TOKEN" SOROSWAP_ROUTER="$TOKEN"
refuses "unknown argument" "usage" "${BASE[@]}" -- --send

CASE="the committed fixed_apr build is uploaded by default"
run APR_BPS=800 TOKEN="$TOKEN" -- --dry-run
expect_status 0
expect_out "fixed_apr_strategy.wasm"

CASE="dry run with an existing token"
run "${BASE[@]}" -- --dry-run
expect_status 0
expect_no_cli
expect_no_out "asset deploy"
expect_out "CDSCWE4GLNBYYTES2OCYDFQA2LLY4RBIAX6ZI32VSUXD7GO6HRPO4A32"
expect_out "--wasm-hash $HASH"
expect_out '--init_args [{"u32":800}]'
expect_out "create_defindex_vault_deposit"
expect_out "CCJUD55AG6W5HAI5LRVNKAE5WDP5XGZBUDS5WNTIVDU7O264UZZE7BRD"
expect_out '"Invest"'
expect_out "transfer"
expect_out "deployments/testnet.json"
expect_out "dry run: nothing was sent"

CASE="dry run issuing the test token"
run APR_BPS=800 FIXED_APR_WASM_HASH="$HASH" TOKEN_CODE=BWBY -- --dry-run
expect_status 0
expect_no_cli
expect_out "change-trust"
expect_out "contract asset deploy"
expect_out "BWBY:"
expect_out " mint "

CASE="dry run uploading the strategy wasm from a file"
echo wasm >"$TMP/fixed_apr.wasm"
run APR_BPS=800 FIXED_APR_WASM="$TMP/fixed_apr.wasm" TOKEN="$TOKEN" -- --dry-run
expect_status 0
expect_no_cli
expect_out "contract upload --wasm $TMP/fixed_apr.wasm"

CASE="a run records token, strategy and vault in the manifest"
# A copy of the script in a scratch tree, so the manifest it writes is not
# the repository's, and a stub CLI that answers like the real one.
mkdir -p "$TMP/tree/scripts/lib" "$TMP/tree/deployments" "$TMP/answer"
cp "$SCRIPT" "$TMP/tree/scripts/"
cp "$ROOT/scripts/lib/offering.sh" "$TMP/tree/scripts/lib/"
echo '{"network":"testnet","contracts":{"offer-allowlist":{"contract_id":"CKEEP"}}}' >"$TMP/tree/deployments/testnet.json"
OWNER=GABDEXIHWESSJFO64VR2GUVZ25JDTTNWEMF3EFPC7Z5I5QMVOFQDYENI
STRATEGY=CBSTRATEGYAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA
VAULT=CBVAULTAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA
cat >"$TMP/answer/stellar" <<SH
#!/usr/bin/env bash
echo "stellar \$*" >>"\$STELLAR_CALLS"
case "\$*" in
  "keys address"*) echo $OWNER ;;
  "contract deploy"*) echo "Transaction hash is $(printf 'a%.0s' {1..64})" >&2; echo $STRATEGY ;;
  *create_defindex_vault_deposit*) echo "Transaction hash is $(printf 'b%.0s' {1..64})" >&2; echo '"$VAULT"' ;;
  *) echo "Transaction hash is $(printf 'c%.0s' {1..64})" >&2 ;;
esac
SH
chmod +x "$TMP/answer/stellar"
: >"$STELLAR_CALLS"
OUT="$(env -i PATH="$TMP/answer:/usr/bin:/bin" HOME="$TMP" STELLAR_CALLS="$STELLAR_CALLS" \
  "${BASE[@]}" bash "$TMP/tree/scripts/defindex-vault.sh" 2>&1)"
STATUS=$?
expect_status 0
M="$TMP/tree/deployments/testnet.json"
q() { python3 -c 'import json, sys; m = json.load(open(sys.argv[1])); print(eval(sys.argv[2], {"m": m}))' "$M" "$1"; }
TXB="$(printf 'b%.0s' {1..64})"
# <python expression over the manifest m>|<expected>|<failure>
while IFS='|' read -r expr want what; do
  [[ "$(q "$expr")" == "$want" ]] || fail "$what"
done <<EOF
m["contracts"]["offer-allowlist"]["contract_id"]|CKEEP|other contracts were not kept
m["contracts"]["defindex-vault"]["contract_id"]|$VAULT|vault not recorded
m["contracts"]["defindex-vault"]["create_tx"]|$TXB|vault tx not recorded
m["contracts"]["defindex-fixed-apr-strategy"]["contract_id"]|$STRATEGY|strategy not recorded
m["contracts"]["defindex-fixed-apr-strategy"]["apr_bps"]|800|APR not recorded
m["contracts"]["yield-token"]["contract_id"]|$TOKEN|token not recorded
m["contracts"]["defindex-vault"]["created_at"] == m["contracts"]["defindex-fixed-apr-strategy"]["deployed_at"]|True|strategy and vault times differ
m["contracts"]["defindex-vault"]["explorer"]["contract"]|https://stellar.expert/explorer/testnet/contract/$VAULT|vault explorer link not recorded
m["contracts"]["defindex-fixed-apr-strategy"]["constructor_args"][3]|[{"u32":800}]|strategy init args not recorded
m["contracts"]["defindex-vault"]["roles"]["2"]|$OWNER|roles not recorded
EOF
grep -q "rebalance --caller $OWNER" "$STELLAR_CALLS" || fail "the first deposit was not invested"

if ((FAILED)); then echo "defindex-vault.test.sh: failures above"; exit 1; fi
echo "defindex-vault.test.sh: all cases passed"
