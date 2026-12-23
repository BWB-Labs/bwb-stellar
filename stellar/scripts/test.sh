#!/usr/bin/env bash
# Run the contract tests the same way CI does.
#
#   scripts/test.sh [cargo test args...]
#
# Two kinds of test need a WASM that exists before the tests compile, and
# only the Stellar CLI builds them (OpenZeppelin 0.7.2 enables soroban-sdk's
# spec-shaking feature). Each contract's upgrade test swaps to a second
# binary, the crate's upgrade-fixture. And the factories' tests deploy the
# real token, sale and distributors from their WASM, as a factory does on
# the network. So: build those, then test.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

command -v stellar >/dev/null || {
  echo "the Stellar CLI is required: https://developers.stellar.org/docs/tools/cli/install-cli" >&2
  exit 1
}

# Copied to a fixed folder so the tests find them wherever cargo builds
# (CARGO_TARGET_DIR included).
echo ">> building the upgrade fixtures and the contracts the factories deploy"
for package in offer-token-upgrade-fixture offer-allowlist-upgrade-fixture offer-sale-upgrade-fixture \
  offer-distributor-upgrade-fixture offer-holdings-distributor-upgrade-fixture \
  offer-factory-upgrade-fixture offer-distributor-factory-upgrade-fixture \
  offer-holdings-distributor-factory-upgrade-fixture \
  offer-token offer-sale offer-distributor offer-holdings-distributor; do
  stellar contract build --package "$package" --out-dir target/fixtures >/dev/null
done

echo ">> script checks"
scripts/defindex-vault.test.sh

echo ">> cargo test"
cargo test --workspace "$@"
