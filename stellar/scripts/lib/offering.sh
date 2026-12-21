# Shared by deploy.sh, offering-addresses.sh and defindex-vault.sh. Sourced,
# not run.
#
# An offering's token, sale contract and two distributors live at addresses
# derived from the deployer and a salt, known before any is deployed. The
# salt comes from the offering identifier, so a retry or a second operator
# recomputes the same addresses:
#
#   salt = sha256("bwb:<offering-id>:<role>"), role = token | sale | distributor |
#   holdings_distributor
#
# The network is deliberately not in the salt: the contract address already
# includes the network ID, and the CLI's name for a network is local config
# (mainnet, public, or any alias), which would give one offering different
# addresses depending on who runs the script.
#
# These are the addresses of contracts deployed directly by scripts/deploy.sh.
# An offering created through the factories lives elsewhere: its addresses
# derive from the factory, not from the deployer, with the role `offer` for
# the token and sale together (the offer factory's `offer_addresses`, a
# distributor factory's `distributor_address`).

# cli <command...>: runs a CLI command, keeping its stdout; on failure, shows
# what the CLI said and exits. Its stderr goes to $ERR, a file the caller
# creates.
cli() {
  local out
  if ! out="$("$@" 2>"$ERR")"; then
    echo "command failed: $*" >&2
    cat "$ERR" >&2
    exit 1
  fi
  printf '%s\n' "$out"
}

# network_passphrase <network> -> the passphrase the CLI's config gives the
# network, or nothing when the CLI does not know it.
network_passphrase() {
  stellar network ls --long 2>/dev/null \
    | awk -v n="$1" '/^Name: /{found=($2==n)} found && /^Network passphrase: /{sub(/^Network passphrase: /,"");print;exit}'
}

# require_offering_id <offering-id>: lowercase letters, digits and dashes
# only, so one offering can't get several addresses from spelling variants,
# and so the CLI alias built from it is valid before any fee is paid.
require_offering_id() {
  [[ "$1" =~ ^[a-z0-9][a-z0-9-]*$ ]] || {
    echo "invalid offering id '$1': use lowercase letters, digits and dashes" >&2
    exit 1
  }
}

# offering_salt <offering-id> <role> -> 64 hex chars
offering_salt() {
  python3 -c 'import hashlib, sys; print(hashlib.sha256(sys.argv[1].encode()).hexdigest())' \
    "bwb:$1:$2"
}

# resolve_source <network>: sets SOURCE, defaulting to the testnet deployer
# on testnet only.
resolve_source() {
  case "$1" in
    testnet) SOURCE="${SOURCE:-bwb-testnet-deployer}" ;;
    *) : "${SOURCE:?SOURCE must be set explicitly for $1 (no default identity outside testnet)}" ;;
  esac
}

# network_explorer <network> -> the stellar.expert base URL for the
# network, or nothing for a network it does not index (a local one).
network_explorer() {
  case "$1" in
    testnet) echo "https://stellar.expert/explorer/testnet" ;;
    mainnet|public) echo "https://stellar.expert/explorer/public" ;;
  esac
}

# crate_role <crate> -> token | sale | distributor | holdings_distributor;
# fails for crates that are not per-offering
crate_role() {
  case "$1" in
    offer-token) echo token ;;
    offer-sale) echo sale ;;
    offer-distributor) echo distributor ;;
    offer-holdings-distributor) echo holdings_distributor ;;
    *) return 1 ;;
  esac
}

# sibling_role <role> -> the role whose address this one's deploy depends on:
# the token mints to the sale's address and the sale names its token. The
# distributor names neither, and the holdings distributor names a token that
# is already deployed, so they have no sibling and print nothing.
sibling_role() {
  case "$1" in
    token) echo sale ;;
    sale) echo token ;;
  esac
}

# offering_address <network> <source> <salt> -> C... address
offering_address() {
  stellar contract id wasm --network "$1" --source-account "$2" --salt "$3" | tail -n1
}

# contract_exists <network> <contract-id> -> exit 0 if deployed, 1 if the
# network says it is not, 2 on any other failure (RPC down, rate limit), so
# a flaky network is never mistaken for "not deployed".
contract_exists() {
  local err
  if err="$(stellar contract info interface --network "$1" --contract-id "$2" 2>&1 >/dev/null)"; then
    return 0
  elif grep -q "Contract not found" <<<"$err"; then
    return 1
  else
    echo "could not check whether $2 exists on $1:" >&2
    echo "$err" >&2
    return 2
  fi
}
