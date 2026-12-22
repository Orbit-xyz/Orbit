-- #501: a merchant cancellation closes the customer's vault on-chain.
--
-- POST /subscriptions/:id/cancel returns an unsigned merchant_cancel_vault
-- transaction and moves the subscription to status 'cancelling', which stops
-- every pull. It becomes 'cancelled' only once get_vault confirms the vault is
-- gone; a rejected signature restores cancellation_previous_status.

-- migrate:up
ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS cancellation_requested_at TIMESTAMP WITH TIME ZONE;
ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS cancellation_previous_status VARCHAR(50);
ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS cancellation_reason TEXT;
ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS cancellation_tx_hash VARCHAR(128);
ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS cancelled_at TIMESTAMP WITH TIME ZONE;
CREATE INDEX IF NOT EXISTS subscriptions_cancelling_idx
    ON subscriptions (cancellation_requested_at)
    WHERE status = 'cancelling';

-- migrate:down
DROP INDEX IF EXISTS subscriptions_cancelling_idx;
ALTER TABLE subscriptions DROP COLUMN IF EXISTS cancelled_at;
ALTER TABLE subscriptions DROP COLUMN IF EXISTS cancellation_tx_hash;
ALTER TABLE subscriptions DROP COLUMN IF EXISTS cancellation_reason;
ALTER TABLE subscriptions DROP COLUMN IF EXISTS cancellation_previous_status;
ALTER TABLE subscriptions DROP COLUMN IF EXISTS cancellation_requested_at;
