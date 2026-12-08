//! DeFindex vault and factory, as deployed on Stellar testnet, for the X2
//! flow test in `tests/flow.rs`. Nothing here is shipped.
//!
//! The binaries in `wasm/` were fetched from testnet by the hashes DeFindex
//! publishes in `public/testnet.contracts.json` of
//! github.com/defindex-io/stellar-contracts at commit
//! c1c231795286aead31c88b7b97026bce06803283 (8 Dec 2026):
//!
//! ```text
//! stellar contract fetch --network testnet --wasm-hash <hash> -o <file>
//! ```
//!
//! | file                    | sha256 (= on-chain wasm hash)                                      |
//! |-------------------------|--------------------------------------------------------------------|
//! | `defindex_vault.wasm`   | `f345228dca59c6605789620e9ec62ff4847a0927c33dac7581a955fe746016be` |
//! | `defindex_factory.wasm` | `baba1e5e12e7f83b49f6f2b6b17f7bc672e38c08dca74f77d66d569c522cfec8` |
//!
//! Both were built by DeFindex with soroban-sdk 22.0.6.
//!
//! `fixed_apr_strategy.wasm` is not installed on testnet, so it was built from
//! `strategies/fixed_apr` at that same commit (soroban-sdk 22.0.3, `--locked`):
//!
//! ```text
//! cargo +1.81.0 build --locked --release --target wasm32-unknown-unknown -p fixed_apr_strategy
//! stellar contract optimize --wasm target/wasm32-unknown-unknown/release/fixed_apr_strategy.wasm
//! ```
//!
//! sha256 of the optimized file: `043ac0956bb877d21b63fe3c2c3bc2a2c7e471780c578dc75a1cd090dffa9e3e`.
//! The vault script uploads this file as `FIXED_APR_WASM`. The test checks the
//! hashes, so a swapped file fails loudly.
#![no_std]

// Generated clients; DeFindex signatures take up to 9 arguments.
#[allow(clippy::too_many_arguments)]
pub mod vault {
    soroban_sdk::contractimport!(file = "wasm/defindex_vault.wasm");
}

#[allow(clippy::too_many_arguments)]
pub mod factory {
    soroban_sdk::contractimport!(file = "wasm/defindex_factory.wasm");
}

pub const VAULT_WASM_HASH: &str =
    "f345228dca59c6605789620e9ec62ff4847a0927c33dac7581a955fe746016be";
pub const FACTORY_WASM_HASH: &str =
    "baba1e5e12e7f83b49f6f2b6b17f7bc672e38c08dca74f77d66d569c522cfec8";

#[allow(clippy::too_many_arguments)]
pub mod fixed_apr {
    soroban_sdk::contractimport!(file = "wasm/fixed_apr_strategy.wasm");
}

pub const FIXED_APR_WASM_HASH: &str =
    "043ac0956bb877d21b63fe3c2c3bc2a2c7e471780c578dc75a1cd090dffa9e3e";
