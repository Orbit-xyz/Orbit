#![cfg(test)]

//! #489: a subscriber cannot change their own price or interval. New terms
//! need the merchant's signature, or must be a plan the merchant published.

use super::*;
use soroban_sdk::{
    testutils::{Address as _, Ledger as _, MockAuth, MockAuthInvoke},
    token::{Client as TokenClient, StellarAssetClient},
    Address, Env, IntoVal, String,
};

const PRICE: i128 = 100_0000000;
const MONTH: u64 = 30 * 24 * 60 * 60;

struct Sub<'a> {
    env: Env,
    orbit: OrbitContractClient<'a>,
    token: Address,
    token_client: TokenClient<'a>,
    user: Address,
    merchant: Address,
}

fn subscribed() -> Sub<'static> {
    let env = Env::default();
    env.mock_all_auths();
    let user = Address::generate(&env);
    let merchant = Address::generate(&env);
    let token = env
        .register_stellar_asset_contract_v2(Address::generate(&env))
        .address();
    let token_client = TokenClient::new(&env, &token);
    StellarAssetClient::new(&env, &token).mint(&user, &(PRICE * 10));
    let orbit = OrbitContractClient::new(&env, &env.register(OrbitContract, ()));
    token_client.approve(&user, &orbit.address, &(PRICE * 10), &5_000_000);
    orbit.create_vault(&user, &merchant, &token, &PRICE, &MONTH);
    env.set_auths(&[]);
    Sub {
        env,
        orbit,
        token,
        token_client,
        user,
        merchant,
    }
}

fn user_signs_update(s: &Sub, amount: i128, interval: u64) -> bool {
    s.env.mock_auths(&[MockAuth {
        address: &s.user,
        invoke: &MockAuthInvoke {
            contract: &s.orbit.address,
            fn_name: "update_vault_terms",
            args: (&s.user, &s.merchant, amount, interval).into_val(&s.env),
            sub_invokes: &[],
        },
    }]);
    s.orbit
        .try_update_vault_terms(&s.user, &s.merchant, &amount, &interval)
        .is_ok()
}

#[test]
fn test_subscriber_alone_cannot_lower_price_or_change_interval() {
    let s = subscribed();
    // A direct contract call signed only by the subscriber, as an attacker
    // would make it without the portal.
    assert!(!user_signs_update(&s, 1, MONTH));
    assert!(!user_signs_update(&s, PRICE, MONTH * 12));

    let vault = s.orbit.get_vault(&s.user, &s.merchant).unwrap();
    assert_eq!(vault.amount_per_interval, PRICE);
    assert_eq!(vault.interval_seconds, MONTH);

    // The merchant still pulls the full price.
    s.env.mock_all_auths();
    s.env.ledger().set_timestamp(MONTH);
    s.orbit.pull_funds(&s.user, &s.merchant);
    assert_eq!(s.token_client.balance(&s.merchant), PRICE);
}

#[test]
fn test_update_vault_terms_works_with_both_signatures() {
    let s = subscribed();
    let args = (&s.user, &s.merchant, PRICE / 2, MONTH).into_val(&s.env);
    let invoke = MockAuthInvoke {
        contract: &s.orbit.address,
        fn_name: "update_vault_terms",
        args,
        sub_invokes: &[],
    };
    s.env.mock_auths(&[
        MockAuth {
            address: &s.user,
            invoke: &invoke,
        },
        MockAuth {
            address: &s.merchant,
            invoke: &invoke,
        },
    ]);
    s.orbit
        .update_vault_terms(&s.user, &s.merchant, &(PRICE / 2), &MONTH);
    let vault = s.orbit.get_vault(&s.user, &s.merchant).unwrap();
    assert_eq!(vault.amount_per_interval, PRICE / 2);
}

fn register_plan(
    s: &Sub,
    merchant: &Address,
    id: &str,
    token: &Address,
    amount: i128,
    interval: u64,
) {
    s.env.mock_all_auths();
    s.orbit.register_plan(
        merchant,
        &String::from_str(&s.env, id),
        token,
        &amount,
        &interval,
        &String::from_str(&s.env, id),
    );
    s.env.set_auths(&[]);
}

fn user_switches(s: &Sub, plan: &str) -> bool {
    let plan_id = String::from_str(&s.env, plan);
    s.env.mock_auths(&[MockAuth {
        address: &s.user,
        invoke: &MockAuthInvoke {
            contract: &s.orbit.address,
            fn_name: "switch_vault_plan",
            args: (&s.user, plan_id.clone()).into_val(&s.env),
            sub_invokes: &[],
        },
    }]);
    s.orbit.try_switch_vault_plan(&s.user, &plan_id).is_ok()
}

#[test]
fn test_subscriber_can_switch_to_a_published_plan() {
    let s = subscribed();
    register_plan(&s, &s.merchant, "basic", &s.token, PRICE / 4, MONTH);
    s.env.mock_all_auths();
    s.env.ledger().set_timestamp(MONTH);
    s.orbit.pull_funds(&s.user, &s.merchant);
    s.env.set_auths(&[]);
    let before = s.orbit.get_vault(&s.user, &s.merchant).unwrap();

    assert!(user_switches(&s, "basic"));
    let vault = s.orbit.get_vault(&s.user, &s.merchant).unwrap();
    assert_eq!(vault.amount_per_interval, PRICE / 4);
    assert_eq!(vault.interval_seconds, MONTH);
    // The cycle is not reset, so the next pull is not pushed back.
    assert_eq!(vault.last_pull_timestamp, before.last_pull_timestamp);
}

#[test]
fn test_switch_rejects_plans_the_merchant_did_not_publish_for_this_vault() {
    let s = subscribed();
    // A plan the subscriber registered as "merchant" themselves.
    register_plan(&s, &s.user, "self-made", &s.token, 1, MONTH);
    assert!(!user_switches(&s, "self-made"));

    // Another merchant's plan.
    let other = Address::generate(&s.env);
    register_plan(&s, &other, "other", &s.token, 1, MONTH);
    assert!(!user_switches(&s, "other"));

    // The right merchant, but a different token.
    let other_token = s
        .env
        .register_stellar_asset_contract_v2(Address::generate(&s.env))
        .address();
    register_plan(&s, &s.merchant, "other-token", &other_token, 1, MONTH);
    assert!(!user_switches(&s, "other-token"));

    // A plan the merchant has withdrawn.
    register_plan(&s, &s.merchant, "retired", &s.token, 1, MONTH);
    s.env.mock_all_auths();
    s.orbit
        .deactivate_plan(&s.merchant, &String::from_str(&s.env, "retired"));
    s.env.set_auths(&[]);
    assert!(!user_switches(&s, "retired"));

    // A plan that does not exist.
    assert!(!user_switches(&s, "missing"));

    let vault = s.orbit.get_vault(&s.user, &s.merchant).unwrap();
    assert_eq!(vault.amount_per_interval, PRICE);
}
