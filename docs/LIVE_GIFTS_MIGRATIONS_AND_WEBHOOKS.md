# Live gifts, plan migrations and webhook tests

This change addresses #455, #465, #466 and #467 together. Live operations fail when their database, signer configuration or chain evidence is unavailable. Demo simulations require NEXT_PUBLIC_DEMO_MODE=true and remain clearly labelled.

## Configuration and rollout

Use the existing Supabase service role and configured Soroban RPC, network passphrase, Orbit contract and USDC token contract. Set GIFT_PASS_PAYMENT_DESTINATION to a treasury account distinct from the purchasing merchant wallet. Set PLAN_MIGRATION_LINK_SECRET to a random server-only secret of at least 32 bytes. FRONTEND_URL determines the subscriber consent-link origin. Never expose this signing secret as a NEXT_PUBLIC_ variable. Rotating it invalidates outstanding consent links.

Migration versions follow the upstream renames already merged for #455. The migration loader now rejects missing down sections too, and the schema regression test loads the actual folder. schema.sql includes the version-ordered migration UP sections so fresh installations include all shipped tables and columns. Keep this snapshot aligned when adding a migration.

The wallet-auth migration uses idempotent table/index creation so recording migrations after schema.sql succeeds. The billing reconciliation definition also preserves its bootstrap merchant scope and RLS. Deployments that already recorded these historical files must review the migration runner's checksum report and reconcile their known applied definitions before upgrading; do not blindly delete migration history or bypass a mismatch.

The secure gift migration invalidates old batches without verified payment snapshots and revokes their codes. It retains non-secret legacy gift metadata in gift_pass_legacy_audit and removes plaintext codes and claim URLs. These discarded secrets cannot be restored by migrate:down. Review existing entitlements and arrange replacements before rollout. No migrations were applied to a deployed database as part of this PR.

## Gift passes

The merchant wizard loads owned 30-day USDC plans. POST /gift-passes/create snapshots the server-calculated amount, token, treasury and batch-specific memo. POST /gift-passes/:id/payment prepares the transfer. The browser checks the transfer terms and asks the connected merchant wallet to sign.

POST /gift-passes/confirm-payment requires a SUCCESS transaction with the exact payer, token, amount, destination and memo. A transaction hash can fund only one batch. Batch locking makes issuance atomic. Codes contain 24 random bytes, are returned once after confirmed payment, and only their SHA-256 hashes are stored. Save new claim links/cards before navigating away. Lists and claim responses never reveal stored hashes or raw codes.

The public claim page connects the recipient wallet and signs a single-use, sequence-zero ownership challenge. Public challenge/claim attempts are rate-limited. The conditional database claim accepts one unexpired, unrevoked pass from a confirmed batch; concurrent or repeated claims cannot both succeed. A merchant can revoke an owned unclaimed pass but cannot PATCH a pass into claimed state. Claiming atomically creates or extends the recipient's subscription, records a `gift_pass_entitlements` audit row with the confirmed payment transaction, and moves `next_billing_date` after the prepaid months. The recurring worker therefore skips pulls while the gift covers the subscription. Gift payments go to the configured `GIFT_PASS_PAYMENT_DESTINATION` treasury, which must be distinct from the purchasing merchant wallet; that treasury is the accounting destination for the prepaid months.

The browser retains only pending payment metadata and transaction hashes for retrying confirmation. A pending RPC result is never presented as confirmed payment. A confirmed failed transaction may be retried with a new payment.

## Plan migrations

Authenticated merchant routes create/list persisted campaigns and their real active legacy subscribers. Empty cohorts stay empty. Legacy plans close to new signups under a database trigger, including coupon inserts. Campaign terms are snapshots: target amount, interval, discount, token, Orbit contract, merchant and subscriber wallet. Amounts use raw token units.

Each subscriber receives a server-HMAC link bound to the subscriber record, nonce and stored approval deadline. The merchant shares those links manually; creating a campaign does not send email or claim notification delivery.

The public /migrate/[token] page displays the new terms and requires the subscription's wallet. It signs and submits an allowance and an update_vault_terms transaction separately, with a fresh account sequence for each. Both carry the request memo. The backend checks both confirmed transaction envelopes and the current vault, then atomically updates the original subscription plan/agreed price and the campaign record. A rejected or pending signature never marks the subscriber migrated. A separate open subscription sharing that merchant/wallet vault blocks migration.

Approval expiry disables migration links. It does not cancel existing on-chain vaults or stop their billing. Cancellation uses the existing vault cancellation flow. If a subscriber stops after the first signature, the confirmed allowance may already have changed even though migration has not completed.

## Webhook tester

Choose an owned registered endpoint subscribed to the selected event. The backend sends the edited JSON object (adding the selected event and test=true), using existing SSRF protection and server-generated signing secrets.

The tester shows the actual HTTP status, measured latency, capped response body, response headers and exact signed request. A network/SSRF failure has status 0 (no HTTP response); it is never converted to HTTP 200. No match reports that no registered endpoint received the event. Failed create/delete requests leave the UI list unchanged.

The verifier and six generated receiver examples support the backend's t=...,n=...,v1=... signature format. Demo delivery output is explicitly simulated.

## Validation

Regression tests cover real-folder migration validation and bootstrap catalog parity, atomic issuance/claiming, payment hash reuse, failed/wrong chain transfers, wallet proof, merchant scoping, expired/revoked/reused codes, migration-link tampering/expiry and actual webhook HTTP 500 evidence.

No dependency installation, local build, typecheck, test execution, database migration or testnet transaction was performed for this change, as requested. CI must run the backend suite and frontend tests/typecheck/lint. Before rollout, complete the testnet payment → issue → claim flow and subscriber migration → actual next pull at the new amount. These acceptance checks remain unverified.
