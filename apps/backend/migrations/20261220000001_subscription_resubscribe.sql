-- #499: a customer who cancelled can subscribe to the same plan again.
--
-- UNIQUE(plan_id, customer_wallet_address) also counted cancelled rows, so a
-- returning customer was refused forever. Only one OPEN subscription per plan
-- and wallet is allowed now; cancelled rows stay as history, together with the
-- payments, invoices and audit entries that point at them.
-- The partial index still serializes concurrent inserts: of two parallel
-- requests for the same plan and wallet, only one can commit.

-- migrate:up
ALTER TABLE subscriptions
    DROP CONSTRAINT IF EXISTS subscriptions_plan_id_customer_wallet_address_key;
CREATE UNIQUE INDEX IF NOT EXISTS subscriptions_open_plan_wallet_idx
    ON subscriptions (plan_id, customer_wallet_address)
    WHERE status <> 'cancelled';
-- History lookups for one wallet and plan, newest first.
CREATE INDEX IF NOT EXISTS subscriptions_plan_wallet_created_idx
    ON subscriptions (plan_id, customer_wallet_address, created_at DESC);

-- migrate:down
-- Fails while a wallet has a cancelled and a newer subscription to the same
-- plan: the old constraint cannot hold both. Remove or merge those rows first.
DROP INDEX IF EXISTS subscriptions_plan_wallet_created_idx;
DROP INDEX IF EXISTS subscriptions_open_plan_wallet_idx;
ALTER TABLE subscriptions
    ADD CONSTRAINT subscriptions_plan_id_customer_wallet_address_key
    UNIQUE (plan_id, customer_wallet_address);
