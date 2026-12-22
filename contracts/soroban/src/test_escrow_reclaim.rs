#![cfg(test)]

//! #492: reclaiming a vault after a long pause must never delete an escrow
//! hold that still has money in it. Disputed holds stay open and can still be
//! resolved or expire, during and after the pause.

extern crate std;

use super::*;
use soroban_sdk::{
    testutils::{Address as _, Events as _, Ledger as _},
    token::{Client as TokenClient, StellarAssetClient},
    xdr, Address, Env, IntoVal, TryFromVal, Val, Vec,
};

const AMOUNT: i128 = 1_000;
const INTERVAL: u64 = 100;
const WINDOW: u64 = 30;
const DISPUTE_TIMEOUT_LEDGERS: u32 = 1_000;

struct Case<'a> {
    env: Env,
    orbit: OrbitContractClient<'a>,
    token: Address,
    token_client: TokenClient<'a>,
    admin: Address,
    user: Address,
    merchant: Address,
    arbiter: Address,
    /// Every escrow id ever created in this case, open or not.
    created: std::vec::Vec<u64>,
}

impl<'a> Case<'a> {
    fn new() -> Self {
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
        StellarAssetClient::new(&env, &token).mint(&user, &1_000_000);
        let orbit = OrbitContractClient::new(&env, &env.register(OrbitContract, ()));
        orbit.set_admin(&admin);
        token_client.approve(&user, &orbit.address, &1_000_000, &5_000_000);
        orbit.create_vault(&user, &merchant, &token, &AMOUNT, &INTERVAL);
        orbit.configure_escrow(
            &user,
            &merchant,
            &arbiter,
            &WINDOW,
            &DISPUTE_TIMEOUT_LEDGERS,
        );
        Case {
            env,
            orbit,
            token,
            token_client,
            admin,
            user,
            merchant,
            arbiter,
            created: std::vec::Vec::new(),
        }
    }

    /// Pull one cycle into escrow at `timestamp`; returns the hold id.
    fn pull_at(&mut self, timestamp: u64) -> u64 {
        self.env.ledger().set_timestamp(timestamp);
        self.orbit.pull_funds(&self.user, &self.merchant);
        let id = self.created.len() as u64;
        assert!(self.orbit.get_escrow(&id).is_some());
        self.created.push(id);
        self.check_balance_covers_holds();
        id
    }

    fn open_holds(&self) -> i128 {
        self.created
            .iter()
            .filter_map(|id| self.orbit.get_escrow(id))
            .map(|hold| hold.amount)
            .sum()
    }

    /// The invariant from #492: the contract always holds at least the sum of
    /// all open escrow holds, and the owed ledger agrees with it.
    fn check_balance_covers_holds(&self) {
        let open = self.open_holds();
        assert!(
            self.token_client.balance(&self.orbit.address) >= open,
            "contract balance no longer covers open holds"
        );
        assert_eq!(self.orbit.get_user_owed_balance(&self.token), open);
    }

    fn tracked_ids(&self) -> Vec<u64> {
        self.env.as_contract(&self.orbit.address, || {
            self.env
                .storage()
                .persistent()
                .get(&FeatureKey::VaultEscrowIds(
                    self.user.clone(),
                    self.merchant.clone(),
                ))
                .unwrap_or_else(|| Vec::new(&self.env))
        })
    }

    fn pause_until_reclaim_allowed(&self) -> u64 {
        self.orbit.pause(&self.admin);
        let at = self.env.ledger().timestamp() + PAUSE_RECOVERY_TIMELOCK_SECONDS + 1;
        self.env.ledger().set_timestamp(at);
        at
    }
}

#[test]
fn test_reclaim_keeps_disputed_hold_and_refunds_the_rest() {
    let mut c = Case::new();
    let paid_out = c.pull_at(10);
    let disputed = c.pull_at(10 + INTERVAL);
    c.orbit.raise_dispute(&c.user, &c.merchant, &disputed);
    c.check_balance_covers_holds();

    let user_before = c.token_client.balance(&c.user);
    c.pause_until_reclaim_allowed();
    c.check_balance_covers_holds();
    c.orbit.reclaim_paused_vault(&c.user, &c.merchant);
    let events = c.env.events().all().filter_by_contract(&c.orbit.address);
    c.check_balance_covers_holds();

    // The undisputed hold came back at once.
    assert!(c.orbit.get_escrow(&paid_out).is_none());
    assert_eq!(c.token_client.balance(&c.user), user_before + AMOUNT);

    // The disputed hold is untouched and still listed for the vault.
    let hold = c
        .orbit
        .get_escrow(&disputed)
        .expect("disputed hold deleted");
    assert!(hold.disputed);
    assert_eq!(hold.amount, AMOUNT);
    assert_eq!(c.tracked_ids(), Vec::from_array(&c.env, [disputed]));
    assert_eq!(c.token_client.balance(&c.orbit.address), AMOUNT);
    assert!(c.orbit.get_vault(&c.user, &c.merchant).is_none());

    // The event names the hold that was left open.
    let name =
        xdr::ScVal::try_from_val(&c.env, &Symbol::new(&c.env, "pause_reclaim_holds_open")).unwrap();
    let open_ids: Val = Vec::from_array(&c.env, [disputed]).into_val(&c.env);
    let expected = xdr::ScVal::try_from_val(&c.env, &open_ids).unwrap();
    let found = events.events().iter().any(|event| match &event.body {
        xdr::ContractEventBody::V0(body) => {
            body.topics.first() == Some(&name) && body.data == expected
        }
    });
    assert!(
        found,
        "no pause_reclaim_holds_open event listing the open hold"
    );
}

#[test]
fn test_arbiter_resolves_dispute_after_reclaim_while_still_paused() {
    let mut c = Case::new();
    let disputed = c.pull_at(10);
    c.orbit.raise_dispute(&c.user, &c.merchant, &disputed);
    c.pause_until_reclaim_allowed();
    c.orbit.reclaim_paused_vault(&c.user, &c.merchant);
    c.check_balance_covers_holds();

    let user_before = c.token_client.balance(&c.user);
    c.orbit.resolve_pull_dispute(&c.arbiter, &disputed, &60);
    c.check_balance_covers_holds();
    assert!(c.orbit.get_escrow(&disputed).is_none());
    assert_eq!(c.token_client.balance(&c.user), user_before + 600);
    assert_eq!(c.token_client.balance(&c.merchant), 400);
    assert_eq!(c.token_client.balance(&c.orbit.address), 0);
    assert_eq!(c.tracked_ids().len(), 0);
}

#[test]
fn test_arbiter_resolves_dispute_after_reclaim_and_unpause() {
    let mut c = Case::new();
    let disputed = c.pull_at(10);
    c.orbit.raise_dispute(&c.user, &c.merchant, &disputed);
    c.pause_until_reclaim_allowed();
    c.orbit.reclaim_paused_vault(&c.user, &c.merchant);
    c.orbit.unpause(&c.admin);
    c.check_balance_covers_holds();

    c.orbit.resolve_pull_dispute(&c.arbiter, &disputed, &100);
    c.check_balance_covers_holds();
    assert_eq!(c.token_client.balance(&c.user), 1_000_000);
    assert_eq!(c.token_client.balance(&c.orbit.address), 0);
}

#[test]
fn test_dispute_can_still_expire_after_reclaim() {
    let mut c = Case::new();
    let disputed = c.pull_at(10);
    c.orbit.raise_dispute(&c.user, &c.merchant, &disputed);
    let raised_at = c.env.ledger().sequence();
    c.pause_until_reclaim_allowed();
    c.orbit.reclaim_paused_vault(&c.user, &c.merchant);
    c.orbit.unpause(&c.admin);

    assert!(c
        .orbit
        .try_claim_expired_dispute(&disputed, &c.user)
        .is_err());
    c.env
        .ledger()
        .set_sequence_number(raised_at + DISPUTE_TIMEOUT_LEDGERS);
    c.orbit.claim_expired_dispute(&disputed, &c.user);
    c.check_balance_covers_holds();
    assert_eq!(c.token_client.balance(&c.user), 1_000_000);
    assert!(c.orbit.get_escrow(&disputed).is_none());
    assert_eq!(c.tracked_ids().len(), 0);
}

#[test]
fn test_settled_holds_leave_the_vault_escrow_list() {
    let mut c = Case::new();
    let claimed = c.pull_at(10);
    let resolved = c.pull_at(10 + INTERVAL);
    c.orbit.raise_dispute(&c.user, &c.merchant, &resolved);
    let open = c.pull_at(10 + 2 * INTERVAL);
    c.orbit.raise_dispute(&c.user, &c.merchant, &open);
    assert_eq!(c.tracked_ids().len(), 3);

    c.env.ledger().set_timestamp(10 + 2 * INTERVAL + WINDOW);
    c.orbit.claim_escrow_funds(&c.merchant, &claimed);
    c.check_balance_covers_holds();
    c.orbit.resolve_pull_dispute(&c.arbiter, &resolved, &0);
    c.check_balance_covers_holds();
    assert_eq!(c.tracked_ids(), Vec::from_array(&c.env, [open]));
}

#[test]
fn test_reclaim_after_vault_was_cancelled_still_refunds_holds() {
    let mut c = Case::new();
    let hold = c.pull_at(10);
    c.orbit.cancel_vault(&c.user, &c.merchant);
    // Cancelling never removes escrow money.
    assert!(c.orbit.get_escrow(&hold).is_some());
    c.check_balance_covers_holds();

    c.pause_until_reclaim_allowed();
    c.orbit.reclaim_paused_vault(&c.user, &c.merchant);
    c.check_balance_covers_holds();
    assert!(c.orbit.get_escrow(&hold).is_none());
    assert_eq!(c.token_client.balance(&c.user), 1_000_000);

    // Nothing left to reclaim: the call fails instead of silently passing.
    assert!(c
        .orbit
        .try_reclaim_paused_vault(&c.user, &c.merchant)
        .is_err());
}

/// Walks through every step that adds or removes escrow money and checks the
/// invariant after each one.
#[test]
fn test_contract_balance_always_covers_open_holds() {
    let mut c = Case::new();
    c.check_balance_covers_holds();
    let a = c.pull_at(10);
    let b = c.pull_at(10 + INTERVAL);
    let d = c.pull_at(10 + 2 * INTERVAL);
    c.orbit.raise_dispute(&c.user, &c.merchant, &d);
    c.check_balance_covers_holds();
    let e = c.pull_at(10 + 3 * INTERVAL);
    c.orbit.raise_dispute(&c.user, &c.merchant, &e);
    c.check_balance_covers_holds();

    c.env.ledger().set_timestamp(10 + 3 * INTERVAL + WINDOW);
    c.orbit.claim_escrow_funds(&c.merchant, &a);
    c.check_balance_covers_holds();

    c.pause_until_reclaim_allowed();
    c.check_balance_covers_holds();
    c.orbit.reclaim_paused_vault(&c.user, &c.merchant);
    c.check_balance_covers_holds();
    assert!(c.orbit.get_escrow(&b).is_none());
    assert!(c.orbit.get_escrow(&d).is_some());
    assert!(c.orbit.get_escrow(&e).is_some());

    c.orbit.resolve_pull_dispute(&c.arbiter, &d, &50);
    c.check_balance_covers_holds();
    c.orbit.unpause(&c.admin);
    c.check_balance_covers_holds();
    c.orbit.resolve_pull_dispute(&c.arbiter, &e, &0);
    c.check_balance_covers_holds();

    assert_eq!(c.open_holds(), 0);
    assert_eq!(c.token_client.balance(&c.orbit.address), 0);
    assert_eq!(
        c.token_client.balance(&c.user) + c.token_client.balance(&c.merchant),
        1_000_000
    );
}
