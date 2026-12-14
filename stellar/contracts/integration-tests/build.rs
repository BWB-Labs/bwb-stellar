//! Tells the tests whether the WASMs the factories deploy are built: the
//! token, the sale and the two distributors. The tests import those
//! binaries at compile time; without them, a plain `cargo test` would fail
//! to compile. Instead, a single test fails with a hint to run
//! `scripts/test.sh`, which builds them first and copies them to
//! `target/fixtures/` at the workspace root, a fixed place whatever
//! CARGO_TARGET_DIR says.
use std::path::Path;

fn main() {
    println!("cargo::rustc-check-cfg=cfg(fixture_missing)");
    let manifest = std::env::var("CARGO_MANIFEST_DIR").unwrap();
    let fixtures = Path::new(&manifest).join("../../target/fixtures");
    let mut missing = false;
    for name in [
        "offer_token.wasm",
        "offer_sale.wasm",
        "offer_distributor.wasm",
        "offer_holdings_distributor.wasm",
    ] {
        let wasm = fixtures.join(name);
        println!("cargo::rerun-if-changed={}", wasm.display());
        missing |= !wasm.exists();
    }
    if missing {
        println!("cargo::rustc-cfg=fixture_missing");
    }
}
