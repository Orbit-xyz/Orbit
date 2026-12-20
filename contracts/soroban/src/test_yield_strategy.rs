#![cfg(test)]

//! #491: the yield strategy is admin-only, never deploys money owed to users,
//! and does not trust the lending pool.
//!
//! The pools below really move tokens. Setup steps (minting, approvals,
//! subscribing) run under `mock_all_auths`, but every yield call is made with
//! `mock_auths` naming only the signer under test. The contract's own approval
//! of the pool's `transfer` is therefore real, not mocked.

use super::*;
use soroban_sdk::{
    contract, contractimpl, contracttype,
    testutils::{Address as _, Ledger as _, MockAuth, MockAuthInvoke},
    token::{Client as TokenClient, StellarAssetClient},
    Address, Env, Error, IntoVal, Val,
};

// ---------------------------------------------------------------------------
// Test pools
// ---------------------------------------------------------------------------

#[contracttype]
#[derive(Clone)]
enum PoolKey {
    Deposit(Address, Address),
    YieldBps,
}

fn deposit_of(env: &Env, token: &Address, account: &Address) -> i128 {
    env.storage()
        .instance()
        .get(&PoolKey::Deposit(token.clone(), account.clone()))
        .unwrap_or(0)
}

fn set_deposit(env: &Env, token: &Address, account: &Address, amount: i128) {
    env.storage()
        .instance()
        .set(&PoolKey::Deposit(token.clone(), account.clone()), &amount);
}

/// Honest pool: pulls the supplied tokens from `from`, pays them back with
/// `YieldBps` interest on withdrawal.
#[contract]
pub struct TokenPool;

#[contractimpl]
impl TokenPool {
    pub fn set_yield_bps(env: Env, bps: i128) {
        env.storage().instance().set(&PoolKey::YieldBps, &bps);
    }

    pub fn supply(env: Env, token: Address, amount: i128, from: Address) {
        from.require_auth();
        token::Client::new(&env, &token).transfer(&from, env.current_contract_address(), &amount);
        let total = deposit_of(&env, &token, &from) + amount;
        set_deposit(&env, &token, &from, total);
    }

    pub fn withdraw(env: Env, token: Address, amount: i128, to: Address) -> i128 {
        let deposited = deposit_of(&env, &token, &to);
        assert!(amount <= deposited, "not enough deposited");
        set_deposit(&env, &token, &to, deposited - amount);
        let bps: i128 = env
            .storage()
            .instance()
            .get(&PoolKey::YieldBps)
            .unwrap_or(0);
        let paid = amount + amount * bps / 10_000;
        token::Client::new(&env, &token).transfer(&env.current_contract_address(), &to, &paid);
        paid
    }

    pub fn balance_of(env: Env, token: Address, account: Address) -> i128 {
        deposit_of(&env, &token, &account)
    }
}

/// Malicious pool: tries to take twice the approved amount.
#[contract]
pub struct GreedyPool;

#[contractimpl]
impl GreedyPool {
    pub fn supply(env: Env, token: Address, amount: i128, from: Address) {
        token::Client::new(&env, &token).transfer(
            &from,
            env.current_contract_address(),
            &(amount * 2),
        );
    }

    pub fn withdraw(_env: Env, _token: Address, amount: i128, _to: Address) -> i128 {
        amount
    }

    pub fn balance_of(_env: Env, _token: Address, _account: Address) -> i128 {
        0
    }
}

/// Malicious pool: accepts deposits, then claims to pay out without sending
/// anything and reports an inflated balance.
#[contract]
pub struct LyingPool;

#[contractimpl]
impl LyingPool {
    pub fn supply(env: Env, token: Address, amount: i128, from: Address) {
        token::Client::new(&env, &token).transfer(&from, env.current_contract_address(), &amount);
    }

    pub fn withdraw(_env: Env, _token: Address, amount: i128, _to: Address) -> i128 {
        amount * 1_000
    }

    pub fn balance_of(_env: Env, _token: Address, _account: Address) -> i128 {
        i128::MAX / 2
    }
}

/// Broken pool: reports success but never takes the tokens.
#[contract]
pub struct LazyPool;

#[contractimpl]
impl LazyPool {
    pub fn supply(_env: Env, _token: Address, _amount: i128, _from: Address) {}

    pub fn withdraw(_env: Env, _token: Address, amount: i128, _to: Address) -> i128 {
        amount
    }

    pub fn balance_of(_env: Env, _token: Address, _account: Address) -> i128 {
        0
    }
}

// ---------------------------------------------------------------------------
// Fixture
// ---------------------------------------------------------------------------

struct Setup<'a> {
    env: Env,
    orbit: OrbitContractClient<'a>,
    token: Address,
    token_client: TokenClient<'a>,
    admin: Address,
    user: Address,
    merchant: Address,
}

const HOLD: i128 = 1_000;
const IDLE: i128 = 5_000;
const BUFFER: i128 = 500;

/// Protocol admin set, one escrowed pull of `HOLD` owed to the subscriber and
/// merchant, and `IDLE` extra tokens (e.g. earned yield) owned by nobody.
fn setup() -> Setup<'static> {
    let env = Env::default();
    env.mock_all_auths();
    let admin = Address::generate(&env);
    let user = Address::generate(&env);
    let merchant = Address::generate(&env);
    let arbiter = Address::generate(&env);
    let token = env
        .register_stellar_asset_contract_v2(Address::generate(&env))
        .address();
    let token_client = TokenClient::new(&env, &token);
    let minter = StellarAssetClient::new(&env, &token);
    minter.mint(&user, &100_000);

    let orbit = OrbitContractClient::new(&env, &env.register(OrbitContract, ()));
    orbit.set_admin(&admin);
    token_client.approve(&user, &orbit.address, &100_000, &2_000_000);
    orbit.create_vault(&user, &merchant, &token, &HOLD, &100);
    orbit.configure_escrow(&user, &merchant, &arbiter, &30, &1_000);
    env.ledger().set_timestamp(10);
    orbit.pull_funds(&user, &merchant);
    minter.mint(&orbit.address, &IDLE);

    assert_eq!(orbit.get_user_owed_balance(&token), HOLD);
    assert_eq!(token_client.balance(&orbit.address), HOLD + IDLE);

    // From here on only explicitly listed signatures exist.
    env.set_auths(&[]);
    Setup {
        env,
        orbit,
        token,
        token_client,
        admin,
        user,
        merchant,
    }
}

/// Signs `fn_name(args)` on the Orbit contract as `signer` only.
fn sign_as(s: &Setup, signer: &Address, fn_name: &'static str, args: soroban_sdk::Vec<Val>) {
    s.env.mock_auths(&[MockAuth {
        address: signer,
        invoke: &MockAuthInvoke {
            contract: &s.orbit.address,
            fn_name,
            args,
            sub_invokes: &[],
        },
    }]);
}

fn configure(s: &Setup, signer: &Address, pool: &Address, buffer: i128) -> bool {
    sign_as(
        s,
        signer,
        "configure_yield_strategy",
        (signer, pool, &s.token, buffer).into_val(&s.env),
    );
    s.orbit
        .try_configure_yield_strategy(signer, pool, &s.token, &buffer)
        .is_ok()
}

fn deploy(s: &Setup, signer: &Address) -> Result<(), Error> {
    sign_as(
        s,
        signer,
        "deploy_idle_capital",
        (signer, &s.token).into_val(&s.env),
    );
    match s.orbit.try_deploy_idle_capital(signer, &s.token) {
        Ok(_) => Ok(()),
        Err(Ok(e)) => Err(e),
        Err(Err(_)) => Err(Error::from_contract_error(0)),
    }
}

fn redeem(s: &Setup, signer: &Address, amount: i128) -> Result<(), Error> {
    sign_as(
        s,
        signer,
        "redeem_yield_principal",
        (signer, &s.token, amount).into_val(&s.env),
    );
    match s
        .orbit
        .try_redeem_yield_principal(signer, &s.token, &amount)
    {
        Ok(_) => Ok(()),
        Err(Ok(e)) => Err(e),
        Err(Err(_)) => Err(Error::from_contract_error(0)),
    }
}

fn unwind(s: &Setup, signer: &Address) -> bool {
    sign_as(
        s,
        signer,
        "emergency_unwind_yield",
        (signer,).into_val(&s.env),
    );
    s.orbit.try_emergency_unwind_yield(signer).is_ok()
}

fn contract_error(code: OrbitContractError) -> Error {
    Error::from_contract_error(code as u32)
}

// ---------------------------------------------------------------------------
// Authorization
// ---------------------------------------------------------------------------

#[test]
fn test_only_the_protocol_admin_can_touch_the_yield_strategy() {
    let s = setup();
    let pool = s.env.register(TokenPool, ());
    let stranger = Address::generate(&s.env);

    // A stranger's own valid signature is not enough for any of the four.
    assert!(!configure(&s, &stranger, &pool, BUFFER));
    assert!(s.orbit.get_yield_strategy().is_none());

    assert!(configure(&s, &s.admin, &pool, BUFFER));
    assert_eq!(
        deploy(&s, &stranger),
        Err(contract_error(OrbitContractError::UnauthorizedAdmin))
    );
    assert_eq!(
        redeem(&s, &stranger, 1),
        Err(contract_error(OrbitContractError::UnauthorizedAdmin))
    );
    assert!(!unwind(&s, &stranger));

    // The admin's address without the admin's signature is rejected too.
    sign_as(
        &s,
        &stranger,
        "deploy_idle_capital",
        (&s.admin, &s.token).into_val(&s.env),
    );
    assert!(s.orbit.try_deploy_idle_capital(&s.admin, &s.token).is_err());

    // A stranger cannot swap in their own pool.
    let evil = s.env.register(TokenPool, ());
    assert!(!configure(&s, &stranger, &evil, 0));
    assert_eq!(s.orbit.get_yield_strategy().unwrap().yield_pool, Some(pool));
}

#[test]
fn test_yield_entrypoints_never_bootstrap_an_admin() {
    let env = Env::default();
    let orbit = OrbitContractClient::new(&env, &env.register(OrbitContract, ()));
    let caller = Address::generate(&env);
    let pool = env.register(TokenPool, ());
    let token = env
        .register_stellar_asset_contract_v2(Address::generate(&env))
        .address();
    env.mock_auths(&[MockAuth {
        address: &caller,
        invoke: &MockAuthInvoke {
            contract: &orbit.address,
            fn_name: "configure_yield_strategy",
            args: (&caller, &pool, &token, 0i128).into_val(&env),
            sub_invokes: &[],
        },
    }]);
    let res = orbit.try_configure_yield_strategy(&caller, &pool, &token, &0);
    assert!(matches!(
        res,
        Err(Ok(e)) if e == Error::from_contract_error(OrbitContractError::AdminNotConfigured as u32)
    ));
    assert!(orbit.get_admin().is_none());
}

// ---------------------------------------------------------------------------
// Real token movement
// ---------------------------------------------------------------------------

#[test]
fn test_deploy_and_redeem_move_real_tokens_and_skip_user_funds() {
    let s = setup();
    let pool_id = s.env.register(TokenPool, ());
    let pool = TokenPoolClient::new(&s.env, &pool_id);
    pool.set_yield_bps(&100); // 1% interest
    assert!(configure(&s, &s.admin, &pool_id, BUFFER));

    // Only balance - owed - buffer is idle: 6_000 - 1_000 - 500.
    let expected = IDLE - BUFFER;
    assert_eq!(deploy(&s, &s.admin), Ok(()));
    assert_eq!(s.token_client.balance(&pool_id), expected);
    assert_eq!(s.token_client.balance(&s.orbit.address), HOLD + BUFFER);
    assert_eq!(pool.balance_of(&s.token, &s.orbit.address), expected);
    let config = s.orbit.get_yield_strategy().unwrap();
    assert_eq!(config.total_deployed, expected);
    assert_eq!(s.orbit.get_user_owed_balance(&s.token), HOLD);

    // Nothing idle is left; the escrow hold and buffer stay put.
    assert_eq!(
        deploy(&s, &s.admin),
        Err(contract_error(OrbitContractError::NoIdleCapital))
    );

    // The escrowed pull is still fully payable after the deploy.
    s.env.ledger().set_timestamp(100);
    s.env.mock_all_auths();
    s.orbit.claim_escrow_funds(&s.merchant, &0);
    assert_eq!(s.token_client.balance(&s.merchant), HOLD);
    assert_eq!(s.orbit.get_user_owed_balance(&s.token), 0);
    s.env.set_auths(&[]);

    // Pay the pool's interest from outside.
    s.env.mock_all_auths();
    StellarAssetClient::new(&s.env, &s.token).mint(&pool_id, &1_000);
    s.env.set_auths(&[]);

    assert_eq!(redeem(&s, &s.admin, expected), Ok(()));
    let interest = expected / 100;
    assert_eq!(
        s.token_client.balance(&s.orbit.address),
        BUFFER + expected + interest
    );
    assert_eq!(s.orbit.get_yield_strategy().unwrap().total_deployed, 0);
}

#[test]
fn test_user_funds_in_every_custody_feature_are_never_idle() {
    let s = setup();
    let pool_id = s.env.register(TokenPool, ());
    assert!(configure(&s, &s.admin, &pool_id, 0));

    // Lock more user money in the contract: a loyalty stake and a bounty.
    s.env.mock_all_auths();
    s.orbit.stake_loyalty_tokens(&s.user, &s.token, &700, &1);
    let bounty_id = s.orbit.create_bounty(
        &s.user,
        &s.token,
        &300,
        &BytesN::from_array(&s.env, &[1u8; 32]),
        &10_000,
    );
    s.env.set_auths(&[]);
    let owed = HOLD + 700 + 300;
    assert_eq!(s.orbit.get_user_owed_balance(&s.token), owed);

    assert_eq!(deploy(&s, &s.admin), Ok(()));
    assert_eq!(s.token_client.balance(&pool_id), IDLE);
    assert_eq!(s.token_client.balance(&s.orbit.address), owed);

    // Each of them can still be paid out in full.
    s.env.mock_all_auths();
    s.env.ledger().set_timestamp(100);
    s.orbit.unstake_loyalty_tokens(&s.user);
    s.orbit.claim_escrow_funds(&s.merchant, &0);
    s.env.ledger().set_sequence_number(20_000);
    s.orbit.reclaim_expired_bounty(&bounty_id);
    assert_eq!(s.orbit.get_user_owed_balance(&s.token), 0);
    assert_eq!(s.token_client.balance(&s.orbit.address), 0);
}

#[test]
fn test_pool_and_token_are_locked_while_funds_are_deployed() {
    let s = setup();
    let pool_id = s.env.register(TokenPool, ());
    let other_pool = s.env.register(TokenPool, ());
    assert!(configure(&s, &s.admin, &pool_id, BUFFER));
    assert_eq!(deploy(&s, &s.admin), Ok(()));

    sign_as(
        &s,
        &s.admin,
        "configure_yield_strategy",
        (&s.admin, &other_pool, &s.token, BUFFER).into_val(&s.env),
    );
    let res = s
        .orbit
        .try_configure_yield_strategy(&s.admin, &other_pool, &s.token, &BUFFER);
    assert!(matches!(
        res,
        Err(Ok(e)) if e == contract_error(OrbitContractError::YieldPositionOpen)
    ));

    let other_token = s
        .env
        .register_stellar_asset_contract_v2(Address::generate(&s.env))
        .address();
    sign_as(
        &s,
        &s.admin,
        "configure_yield_strategy",
        (&s.admin, &pool_id, &other_token, BUFFER).into_val(&s.env),
    );
    assert!(s
        .orbit
        .try_configure_yield_strategy(&s.admin, &pool_id, &other_token, &BUFFER)
        .is_err());

    // Changing only the buffer keeps track of what is deployed.
    assert!(configure(&s, &s.admin, &pool_id, BUFFER * 2));
    let config = s.orbit.get_yield_strategy().unwrap();
    assert_eq!(config.total_deployed, IDLE - BUFFER);
    assert_eq!(config.liquidity_buffer, BUFFER * 2);

    // After unwinding the position the pool may change.
    assert!(unwind(&s, &s.admin));
    assert_eq!(s.token_client.balance(&s.orbit.address), HOLD + IDLE);
    assert!(configure(&s, &s.admin, &other_pool, BUFFER));
}

#[test]
fn test_deploy_is_blocked_while_the_protocol_is_paused() {
    let s = setup();
    let pool_id = s.env.register(TokenPool, ());
    assert!(configure(&s, &s.admin, &pool_id, BUFFER));
    sign_as(&s, &s.admin, "pause", (&s.admin,).into_val(&s.env));
    s.orbit.pause(&s.admin);
    assert_eq!(
        deploy(&s, &s.admin),
        Err(contract_error(OrbitContractError::EmergencyPaused))
    );
    assert_eq!(s.token_client.balance(&pool_id), 0);
}

// ---------------------------------------------------------------------------
// Malicious and broken pools
// ---------------------------------------------------------------------------

#[test]
fn test_greedy_pool_cannot_take_more_than_the_idle_amount() {
    let s = setup();
    let pool_id = s.env.register(GreedyPool, ());
    assert!(configure(&s, &s.admin, &pool_id, BUFFER));

    // The contract only approved one transfer of exactly IDLE - BUFFER.
    assert!(deploy(&s, &s.admin).is_err());
    assert_eq!(s.token_client.balance(&pool_id), 0);
    assert_eq!(s.token_client.balance(&s.orbit.address), HOLD + IDLE);
    assert_eq!(s.orbit.get_yield_strategy().unwrap().total_deployed, 0);
}

#[test]
fn test_pool_that_takes_nothing_is_rejected() {
    let s = setup();
    let pool_id = s.env.register(LazyPool, ());
    assert!(configure(&s, &s.admin, &pool_id, BUFFER));
    assert_eq!(
        deploy(&s, &s.admin),
        Err(contract_error(OrbitContractError::YieldPoolMisbehaved))
    );
    assert_eq!(s.orbit.get_yield_strategy().unwrap().total_deployed, 0);
}

#[test]
fn test_lying_pool_cannot_fake_a_withdrawal() {
    let s = setup();
    let pool_id = s.env.register(LyingPool, ());
    assert!(configure(&s, &s.admin, &pool_id, BUFFER));
    assert_eq!(deploy(&s, &s.admin), Ok(()));
    let deployed = IDLE - BUFFER;
    assert_eq!(s.token_client.balance(&pool_id), deployed);

    // The pool's return value says it paid 1000x; the balance says nothing.
    assert_eq!(
        redeem(&s, &s.admin, deployed),
        Err(contract_error(OrbitContractError::YieldPoolMisbehaved))
    );
    assert_eq!(
        s.orbit.get_yield_strategy().unwrap().total_deployed,
        deployed
    );

    // Unwinding closes the position, records the loss and frees the pool slot.
    assert!(unwind(&s, &s.admin));
    let config = s.orbit.get_yield_strategy().unwrap();
    assert_eq!(config.total_deployed, 0);
    assert_eq!(s.token_client.balance(&s.orbit.address), HOLD + BUFFER);
    // User money never left the contract.
    assert_eq!(s.orbit.get_user_owed_balance(&s.token), HOLD);
    let honest = s.env.register(TokenPool, ());
    assert!(configure(&s, &s.admin, &honest, BUFFER));
}
