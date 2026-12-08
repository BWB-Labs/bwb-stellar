//! X2 yield flow on DeFindex's own vault and factory binaries (see src/lib.rs):
//! create a vault through the factory, deposit as the investor, let time pass,
//! check the share value went up, withdraw every share.
//!
//! The strategy is DeFindex's own `fixed_apr` (yield = balance x APR x time,
//! credited on harvest, paid from tokens funded into the strategy), built from
//! source because it is not installed on testnet (see src/lib.rs).
#![cfg(test)]

use defindex_flow::{
    factory, fixed_apr, vault, FACTORY_WASM_HASH, FIXED_APR_WASM_HASH, VAULT_WASM_HASH,
};
use soroban_sdk::{
    testutils::{Address as _, Ledger},
    token::{StellarAssetClient, TokenClient},
    vec, Address, Bytes, BytesN, Env, IntoVal, Map, String, Symbol, Val, Vec,
};

// --- setup -------------------------------------------------------------------

const UNIT: i128 = 10_000_000; // 7 decimals
const APR_BPS: u32 = 1_000; // 10% a year
const DAY: u64 = 86_400;

struct Setup {
    env: Env,
    token: TokenClient<'static>,
    vault: vault::Client<'static>,
    strategy: Address,
    manager: Address,
}

fn setup() -> Setup {
    let env = Env::default();
    env.mock_all_auths();
    env.ledger().with_mut(|l| l.timestamp = 1_765_000_000);

    let admin = Address::generate(&env);
    let manager = Address::generate(&env);
    let asset = env.register_stellar_asset_contract_v2(admin).address();
    let token = TokenClient::new(&env, &asset);
    let mint = StellarAssetClient::new(&env, &asset);

    let strategy = env.register(
        fixed_apr::WASM,
        (
            asset.clone(),
            Vec::<Val>::from_array(&env, [APR_BPS.into_val(&env)]),
        ),
    );
    mint.mint(&strategy, &(1_000_000 * UNIT)); // reward tokens the yield is paid from

    let strategy_hash: BytesN<32> = env
        .crypto()
        .sha256(&Bytes::from_slice(&env, fixed_apr::WASM))
        .into();
    assert_eq!(hex(&strategy_hash), FIXED_APR_WASM_HASH);

    // The pinned vault and factory binaries are the ones deployed on testnet.
    let vault_hash = env.deployer().upload_contract_wasm(vault::WASM);
    assert_eq!(hex(&vault_hash), VAULT_WASM_HASH);
    let factory_hash: BytesN<32> = env
        .crypto()
        .sha256(&Bytes::from_slice(&env, factory::WASM))
        .into();
    assert_eq!(hex(&factory_hash), FACTORY_WASM_HASH);

    let factory = factory::Client::new(
        &env,
        &env.register(
            factory::WASM,
            (
                Address::generate(&env),
                Address::generate(&env),
                2_000u32,
                vault_hash,
            ),
        ),
    );

    // Roles: 0 emergency manager, 1 fee receiver, 2 manager, 3 rebalance manager.
    let mut roles = Map::new(&env);
    for role in 0u32..4 {
        roles.set(role, manager.clone());
    }
    let mut name_symbol = Map::new(&env);
    name_symbol.set(
        String::from_str(&env, "name"),
        String::from_str(&env, "BWB yield"),
    );
    name_symbol.set(
        String::from_str(&env, "symbol"),
        String::from_str(&env, "BWBY"),
    );
    let assets = vec![
        &env,
        factory::AssetStrategySet {
            address: asset.clone(),
            strategies: vec![
                &env,
                factory::Strategy {
                    address: strategy.clone(),
                    name: String::from_str(&env, "fixed_apr"),
                    paused: false,
                },
            ],
        },
    ];
    let vault_address = factory.create_defindex_vault(
        &roles,
        &100u32,
        &assets,
        &Address::generate(&env), // soroswap router, unused with one asset
        &name_symbol,
        &false,
    );
    let vault = vault::Client::new(&env, &vault_address);

    // First deposit by BWB, as the vault script does: it absorbs the vault's
    // minimum liquidity. The vault invests later deposits in the ratio already
    // invested, so this first one stays idle until the manager allocates it.
    mint.mint(&manager, &(10 * UNIT));
    vault.deposit(
        &vec![&env, 10 * UNIT],
        &vec![&env, 10 * UNIT],
        &manager,
        &true,
    );
    vault.rebalance(
        &manager,
        &vec![
            &env,
            vault::Instruction::Invest(strategy.clone(), 10 * UNIT),
        ],
    );

    Setup {
        env,
        token,
        vault,
        strategy,
        manager,
    }
}

fn hex(hash: &BytesN<32>) -> std::string::String {
    hash.to_array().iter().map(|b| format!("{b:02x}")).collect()
}

fn fund(s: &Setup, who: &Address, amount: i128) {
    StellarAssetClient::new(&s.env, &s.token.address).mint(who, &amount);
}

// --- tests -------------------------------------------------------------------

#[test]
fn investor_deposits_earns_and_withdraws_everything() {
    let s = setup();
    let ana = Address::generate(&s.env);
    let amount = 1_000 * UNIT;
    fund(&s, &ana, amount);

    let (_, shares, _) = s
        .vault
        .deposit(&vec![&s.env, amount], &vec![&s.env, amount], &ana, &true);

    // The deposit needs Ana's signature, for exactly this call.
    let auths = s.env.auths();
    let (signer, call) = &auths[0];
    assert_eq!(signer, &ana);
    assert_eq!(
        call.function,
        soroban_sdk::testutils::AuthorizedFunction::Contract((
            s.vault.address.clone(),
            Symbol::new(&s.env, "deposit"),
            (
                vec![&s.env, amount],
                vec![&s.env, amount],
                ana.clone(),
                true
            )
                .into_val(&s.env),
        ))
    );
    assert!(shares > 0);
    assert_eq!(s.vault.balance(&ana), shares);
    assert_eq!(s.token.balance(&ana), 0);
    // Invested straight into the strategy, next to BWB's first deposit.
    let invested = fixed_apr::Client::new(&s.env, &s.strategy).balance(&s.vault.address);
    assert_eq!(invested, 10 * UNIT + amount);
    let value_at_deposit = s
        .vault
        .get_asset_amounts_per_shares(&shares)
        .get(0)
        .unwrap();
    assert!(value_at_deposit <= amount && value_at_deposit >= amount - 1);

    // 30 days later; the keeper harvests the strategy.
    s.env.ledger().with_mut(|l| l.timestamp += 30 * DAY);
    fixed_apr::Client::new(&s.env, &s.strategy).harvest(&s.vault.address, &None);

    let value_now = s
        .vault
        .get_asset_amounts_per_shares(&shares)
        .get(0)
        .unwrap();
    assert!(
        value_now > value_at_deposit,
        "{value_now} <= {value_at_deposit}"
    );

    // Withdraw is always every share.
    s.vault.withdraw(&shares, &vec![&s.env, 0], &ana);
    assert_eq!(s.vault.balance(&ana), 0);
    assert!(
        s.token.balance(&ana) > amount,
        "got {}",
        s.token.balance(&ana)
    );
}

#[test]
fn deposit_is_accepted_while_the_strategy_is_paused() {
    let s = setup();
    let strategy = fixed_apr::Client::new(&s.env, &s.strategy);
    s.vault.pause_strategy(&s.strategy, &s.manager);
    let invested_before = strategy.balance(&s.vault.address);

    let ana = Address::generate(&s.env);
    let amount = 1_000 * UNIT;
    fund(&s, &ana, amount);
    let deposit = s
        .vault
        .try_deposit(&vec![&s.env, amount], &vec![&s.env, amount], &ana, &true);

    // Accepted: Ana gets shares, and her money stays idle in the vault.
    let (_, shares, _) = deposit.expect("deposit refused").expect("deposit refused");
    assert!(shares > 0);
    assert_eq!(s.vault.balance(&ana), shares);
    assert_eq!(strategy.balance(&s.vault.address), invested_before);
    assert_eq!(s.token.balance(&s.vault.address), amount);

    // And she can take it all back while the strategy is still paused.
    s.vault.withdraw(&shares, &vec![&s.env, 0], &ana);
    assert_eq!(s.vault.balance(&ana), 0);
    assert!(s.token.balance(&ana) >= amount - 1);
}
