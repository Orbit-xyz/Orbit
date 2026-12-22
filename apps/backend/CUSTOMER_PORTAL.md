# Customer portal authentication and endpoints (#74)

The portal is separate from merchant API-key authentication. **Do not trust a
wallet_address from request parameters** for authorization: only a verified
session's `sub` claim determines the wallet for data reads/cancellation.

1. Generate a unique, secret 32+ byte signing key and set
   `CUSTOMER_PORTAL_JWT_SECRET` in the backend deployment environment. Never
   use the sample value from tests or expose the secret to the frontend.
2. Apply `customer-portal-schema.sql` as a migration to your existing Supabase
   database. New deployments can use the updated `schema.sql` once patched.
3. `POST /customer-portal/auth` with `{"wallet_address":"G..."}` creates a
   single-use, five-minute challenge. Wallet signs **the exact UTF-8 bytes**
   of the `message` (not a transaction, and not just the nonce). Use Freighter's
   message-signing API or an equivalent Ed25519 wallet signature.
4. `POST /customer-portal/auth` with `wallet_address`, `challenge_id`, and
   `signature` (standard base64 of 64 raw Ed25519 signature bytes) verifies
   the wallet and consumes the challenge atomically. Returns a signed
   **15-minute** bearer JWT. Rate-limit auth endpoints at the edge as well.
5. `GET /customer-portal/subscriptions?page=1&limit=50` lists `active` and
   `past_due` subscriptions across plans and merchants for that signed-in
   wallet only (#490). Each entry has exactly the fields of `PortalSubscription`
   in `apps/frontend/src/lib/customer-portal-api.ts`, the single shared type for
   this response. A past-due entry carries `failure` (`code`, a customer-facing
   `reason`, `occurred_at`, taken from `last_failure`) and `access_ends_at`: the
   dunning run at which `processDunningRetries` cancels the subscription,
   projected from `next_dunning_retry_at` and `retry_count` with the default
   Day 1 / 3 / 5 / 7 schedule (`projectDunningCancellation` in `dunning.js`).
6. `GET /customer-portal/receipts` lists confirmed on-chain pull audit
   confirmations for the verified wallet. The returned `download_url` points
   to `GET /customer-portal/receipts/:id/download`, returning a downloadable
   JSON confirmation with transaction hash and explorer URL; this is *not*
   a tax invoice and does **not** imply a verified numeric amount.
7. `POST /customer-portal/cancel` with `{"subscription_id":"UUID"}` prepares
   unsigned `cancel_vault` XDR using the wallet as source. The wallet must
   approve/sign and broadcast it. **Preparing does not revoke the vault or
   update the subscription database status**; reconcile only after chain
   confirmation. The merchant's address comes from the stored plan relation.
   Past-due subscriptions can be cancelled the same way (#490).
8. `POST /customer-portal/retry` with `{"subscription_id":"UUID"}` (#490) asks
   for a failed payment of a `past_due` subscription to be tried again. Pulls
   need the merchant's signature, so the customer never signs a pull: the
   backend reads the vault (`get_vault`), the customer's token `balance` and
   `allowance` to the Orbit contract through simulation, and then asks the
   recurring pull worker to retry the failed billing cycle.
   - `402` with `code: "insufficient_funds"`: the response lists
     `required_amount`, `balance`, `allowance`, `balance_shortfall` and
     `allowance_shortfall` in raw token units. When the allowance is short it
     also includes `approval`, an unsigned token `approve` transaction for 12
     billing cycles that the customer signs before retrying.
   - `200` `{status:"settled"}` once the pull is confirmed; the subscription is
     `active` again. `202` `{status:"pending"}` while a transaction is still
     being confirmed.
   - `429` with `Retry-After`: one retry per billing cycle every 15 minutes,
     enforced in the database (`rearm_recurring_pull_cycle`) across instances.
   - `409` with `code: "vault_terms_mismatch"` when the vault no longer matches
     the plan (see below). `503` when `RECURRING_PULLS_ENABLED` is off.
   A cycle is never charged twice: only a cycle in state `failed` is re-armed.
   If its earlier transaction hash landed (`SUCCESS`) the worker settles that
   hash instead of submitting a new pull; an unknown outcome is refused.
9. `GET /customer-portal/subscriptions/:id/plans` lists the other plans of the
   same merchant, and `POST /customer-portal/change-plan` with
   `{"subscription_id":"UUID","plan_id":"UUID"}` prepares unsigned
   `switch_vault_plan(customer, plan_id)` XDR (#489). There is no free amount
   field: the contract only adopts the terms of an active plan in the merchant's
   on-chain catalog (`register_plan`, with the backend plan UUID as `plan_id`),
   and `update_vault_terms` now needs the merchant's signature as well. The
   request is stored as `metadata.pending_plan_change`; the reconciler switches
   the subscription's `plan_id` once the vault on-chain carries that plan's
   terms.
10. `POST /customer-portal/logout` revokes the DB session. Expired sessions
   It also accepts a `cancelled` subscription whose vault is still open (#501),
   unless another open subscription with that merchant still uses the vault.
8. `GET /customer-portal/open-vaults` lists cancelled subscriptions whose vault
   is still open on-chain, so the merchant could still pull from it (#501).
   The portal shows them with a "Close vault" button that goes through step 7.
   Answers `503` when `ORBIT_CONTRACT_ID` is not configured.
9. `POST /customer-portal/logout` revokes the DB session. Expired sessions
   are rejected even if a token's signature is valid.

## Vault terms and billing (#489)

Before every automated pull, and on every reconciliation sweep, the vault's
`amount_per_interval`, `interval_seconds` and token (`USDC_CONTRACT_ID`, when
set) are compared with the plan (`vault-terms.js`). Accepted amounts: the plan
price; fiat plans within the oracle slippage tolerance of the stored quote; an
active coupon verified on-chain. Loyalty discounts are applied by the contract
at pull time and do not change the vault amount. On any other difference the
pull is not made, the subscription becomes `past_due` with
`last_failure.code = "vault_terms_mismatch"`, and the merchant receives a
`subscription.terms_mismatch` webhook and an inbox notification (once per
distinct set of vault terms). The manual `/trigger-pull` route refuses with
`409` in the same case.

All portal data endpoints require `Authorization: Bearer <customer JWT>` and
`Cache-Control: no-store` should be set by the deployment's reverse proxy as
well. The service role alone may read the protected view and tables.

## Legacy subscription routes secured

The legacy `GET /subscriptions/:id/timeline` and `POST` routes for
`/subscriptions/:id/cancel`, `/subscriptions/:id/refund`, and
`/subscriptions/:id/recovery-link` now require an **authenticated merchant API
key** and check that the subscription's plan belongs to that merchant. A
cross-merchant request returns 404 without revealing the record.

**Compatibility note:** the existing browser dashboard calls some of these
routes without a merchant key. Those calls will receive 401 until the app is
updated to use an authenticated, server-side merchant API proxy. Do **not** put
merchant API keys in browser JavaScript or weaken these checks to restore the
old behavior. Customer JWTs are accepted only by `/customer-portal/*` routes.
Other legacy backend endpoints should undergo their own authorization audit.

## Testing

```bash
cd apps/backend
npm ci
npm test
```

A live testnet check should verify that prepared cancellation XDR signs and
successfully executes against the deployed Soroban contract. Unit tests use
local Stellar keypairs and mocked Supabase, not production credentials.
