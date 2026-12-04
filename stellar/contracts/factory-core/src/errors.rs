use soroban_sdk::contracterror;

/// Errors every factory shares, in BWB's 6500–6599 range. A call by an
/// account that is not the owner has no code here: the owner is one stored
/// address, so the host refuses the missing signature itself. Codes from
/// the contracts a factory creates and calls surface unchanged.
#[contracterror]
#[repr(u32)]
pub enum FactoryError {
    /// The caller signed but is not a deployer.
    NotDeployer = 6500,
    /// The factory has no WASM hash under the name it needs to deploy.
    WasmHashNotSet = 6501,
    /// `set_wasm_hash` with a name the factory deploys nothing under.
    UnknownWasmName = 6502,
}
