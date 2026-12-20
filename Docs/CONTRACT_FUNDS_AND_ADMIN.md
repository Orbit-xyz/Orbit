# Contract funds, admin checks and subscription terms

This page explains how the Soroban contract (`contracts/soroban`) protects money
it holds for users, which calls need the protocol admin, and who can change a
subscription's price. It covers #489, #491 and #492.

## Who can change a subscription's terms (#489)

| Change | Who signs |
|---|---|
| Pause, resume, cancel | Subscriber alone |
| Any amount or interval (`update_vault_terms`, `update_vault`) | Subscriber **and** merchant |
| Switch to another published plan (`switch_vault_plan`) | Subscriber alone |

`switch_vault_plan(user, plan_id)` only accepts a plan from the on-chain catalog
(`register_plan`) that is active, belongs to the vault's merchant and uses the
vault's token. It does not reset the billing cycle, so switching cannot push the
next pull back. The backend uses the database plan UUID as the on-chain
`plan_id`.

The backend also compares every vault with its plan before a pull and in the
reconciler, and reports a mismatch to the merchant. Coupons, loyalty discounts
and fiat plans are allowed for. See `apps/backend/vault-terms.js`.

## Money the contract owes to users (#491)

The contract keeps one running total per token of the money it holds for users:

- subscription escrow holds
- milestone projects and milestone escrows, including dispute bonds
- payroll escrows and Merkle payrolls
- payment streams
- bounties
- loyalty stakes
- revenue pools
- gas subsidy pools

Every deposit into the contract adds to the total, and every payout subtracts
from it. `get_user_owed_balance(token)` returns it.

A payout never fails because of this total. If the total would go below zero,
it stops at zero instead. This can happen with funds that came in before the
upgrade that added the total. **If you upgrade a contract that already holds
user funds, raise the yield `liquidity_buffer` to cover them before you deploy
anything.**

## Yield strategy (#491)

All four yield calls check the stored protocol admin with
`require_protocol_admin`. That check fails if no admin is set. Unlike
`set_admin`, it never makes the caller the admin.

| Entrypoint | Rules |
|---|---|
| `configure_yield_strategy(admin, pool, token, buffer)` | Admin only. You cannot change the pool or token while `total_deployed > 0`. Changing only the buffer keeps `total_deployed`. |
| `deploy_idle_capital(admin, token)` | Admin only. Fails while the protocol is paused. Deploys `balance - owed - buffer`. |
| `redeem_yield_principal(admin, token, amount)` | Admin only. Fails if the contract's balance went up by less than `amount`. |
| `emergency_unwind_yield(admin)` | Admin only. Takes back whatever the pool pays and sets `total_deployed` to 0. Any loss is reported as `shortfall`. |

The pool is never trusted:

- On deploy, the contract approves a single `token.transfer(contract, pool,
  amount)` with `authorize_as_current_contract`. The pool cannot take more than
  that, or take it for any other call.
- Before and after each pool call, the contract reads its own token balance. A
  deploy that moved a different amount reverts. The amount received on
  withdrawal is measured from that balance, and the pool's return value is
  ignored.
- `emergency_unwind_yield` still completes if the pool reverts or pays nothing.
  This lets the admin close a broken or hostile position and switch pools.

The tests in `src/test_yield_strategy.rs` use pools that really move tokens. They
also cover pools that try to take too much, take nothing, or lie on withdrawal.

### Audit of other entrypoints with an admin argument

| Entrypoint | Check |
|---|---|
| `set_admin`, `upgrade`, `pause`, `unpause`, `set_protocol_fee` | `bootstrap_or_require_admin`: compares with the stored admin. If no admin is set yet, the first caller becomes admin, so call `set_admin` when you deploy. |
| `propose_admin`, `queue_param_update`, `execute_param_update` | Compare with the stored admin and fail if none is set. |
| `claim_admin` | Compares with the pending proposed admin. |
| `set_reward_root` | Compares with the reward admin. If no reward admin is set, it must match the protocol admin when one exists. |

## Escrow holds after a long pause (#492)

`reclaim_paused_vault` is the subscriber's escape hatch after the pause timelock
has passed:

- Holds without a dispute are refunded to the subscriber at once, and their
  records are deleted.
- **Disputed holds are kept.** Their records and ids stay in `VaultEscrowIds`,
  and their storage lifetime is extended. The ids are listed in the
  `pause_reclaim_holds_open` event.
- The arbitrator can still call `resolve_pull_dispute`. Once the dispute
  timeout passes, either party can still call `claim_expired_dispute`. Both work
  while the protocol is paused, after it is unpaused, and after the vault has
  been reclaimed or cancelled.

**Long-pause policy:** a long pause does not release disputed money by itself.
The dispute timeout that the subscriber and merchant agreed to in
`configure_escrow` already limits how long the money can stay locked. The
arbitrator path does not depend on the protocol admin either. Releasing the
money to one side because the protocol is paused would let that side win the
dispute without a decision.

When a hold is paid out by `claim_escrow_funds`, `resolve_pull_dispute` or
`claim_expired_dispute`, its id is removed from `VaultEscrowIds`. The list
therefore only names holds that still have money in them.

`cancel_vault`, `merchant_cancel_vault` and `prune_vault` never delete escrow
holds.

`src/test_escrow_reclaim.rs` checks one invariant after every step: the
contract's token balance is at least the sum of all open holds, and the
owed-balance total matches it.
