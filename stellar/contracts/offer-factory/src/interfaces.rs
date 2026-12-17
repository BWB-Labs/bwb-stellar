//! What the factory knows of the contracts it creates and calls: the
//! constructor arguments of `offer-token` and `offer-sale` that it fills
//! itself, and the two calls it makes after deploying. Hand-written, so
//! this WASM carries none of their code. A `#[contracttype]` struct is
//! encoded as a map keyed by field name, so each type here must match the
//! real one field by field; the tests deploy the real WASMs, and a field
//! that drifts fails every creation.
use soroban_sdk::{contractclient, contracttype, Address, Env, Symbol};

/// `offer-token`'s `PowerHolders`.
#[contracttype]
pub struct TokenPowerHolders {
    pub admin: Address,
    pub xfer_admin: Address,
    pub pauser: Address,
    pub upgrader: Address,
}

/// `offer-sale`'s `PowerHolders`.
#[contracttype]
pub struct SalePowerHolders {
    pub owner: Address,
    pub pauser: Address,
    pub upgrader: Address,
}

/// `offer-sale`'s `Contracts`.
#[contracttype]
pub struct SaleContracts {
    pub token: Address,
    pub payment_asset: Address,
    pub allowlist: Address,
}

/// The role a sale needs on the allowlist to consume allocations.
pub const SALE_ROLE: &str = "sale";

// The traits exist for the clients the attribute derives from them.
#[allow(dead_code)]
#[contractclient(name = "AllowlistClient")]
pub trait Allowlist {
    fn grant_role(e: Env, account: Address, role: Symbol, caller: Address);
}

#[allow(dead_code)]
#[contractclient(name = "SaleClient")]
pub trait Sale {
    fn activate(e: Env);
}
