-- Payout splits keep the merchant's share and retry safely (#495).
--
-- 1. Retry bookkeeping: `attempts` is the compare-and-swap counter that lets only
--    one worker send a distribution per attempt; `submitted_at` records when the
--    signed transaction hash was stored, so a NOT_FOUND transaction is resent only
--    after its time bounds have passed.
-- 2. `skipped` status: merchants that split on-chain with set_revenue_splits are
--    paid out by the contract, so the off-chain forwarder records and skips them.
-- 3. Corrections: allocatePayoutSplits used to give every unallocated basis point
--    to the largest split, so the stored distributions of a settlement always
--    summed to the full amount even when the splits allocated less than 100%.
--    For those settlements the original amount is the sum of their rows, and each
--    partner's correct share is floor(total * bps / 10000).
--      - Rows that never moved money (pending, failed) get the correct amount;
--        the old one is kept in original_amount_usdc_units.
--      - Rows that may have moved money (submitted, settled) keep the amount that
--        was sent and record the excess in overpaid_usdc_units for review.
--    payout_distribution_overpayments lists them.
-- migrate:up
ALTER TABLE payout_distributions ADD COLUMN IF NOT EXISTS attempts INTEGER NOT NULL DEFAULT 0;
ALTER TABLE payout_distributions ADD COLUMN IF NOT EXISTS submitted_at TIMESTAMP WITH TIME ZONE;
ALTER TABLE payout_distributions ADD COLUMN IF NOT EXISTS original_amount_usdc_units NUMERIC;
ALTER TABLE payout_distributions ADD COLUMN IF NOT EXISTS overpaid_usdc_units NUMERIC;
ALTER TABLE payout_distributions ADD COLUMN IF NOT EXISTS amount_corrected_at TIMESTAMP WITH TIME ZONE;

ALTER TABLE payout_distributions DROP CONSTRAINT IF EXISTS payout_distributions_status_check;
ALTER TABLE payout_distributions ADD CONSTRAINT payout_distributions_status_check
    CHECK (status IN ('pending', 'submitted', 'settled', 'failed', 'skipped'));

CREATE INDEX IF NOT EXISTS payout_distributions_retry_idx
    ON payout_distributions (status, created_at)
    WHERE status IN ('pending', 'submitted', 'failed');

WITH settlements AS (
    SELECT primary_tx_hash, SUM(amount_usdc_units) AS total
    FROM payout_distributions
    GROUP BY primary_tx_hash
    -- skip settlements already corrected, so running this again changes nothing
    HAVING SUM(percentage_basis_points) < 10000 AND COUNT(amount_corrected_at) = 0
),
expected AS (
    SELECT d.id, FLOOR(s.total * d.percentage_basis_points / 10000) AS correct
    FROM payout_distributions d
    JOIN settlements s ON s.primary_tx_hash = d.primary_tx_hash
)
UPDATE payout_distributions d
SET original_amount_usdc_units = CASE WHEN d.status IN ('pending', 'failed') THEN d.amount_usdc_units ELSE NULL END,
    amount_usdc_units = CASE WHEN d.status IN ('pending', 'failed') THEN e.correct ELSE d.amount_usdc_units END,
    overpaid_usdc_units = CASE WHEN d.status IN ('submitted', 'settled') THEN d.amount_usdc_units - e.correct ELSE NULL END,
    amount_corrected_at = NOW(),
    updated_at = NOW()
FROM expected e
WHERE e.id = d.id AND d.amount_usdc_units <> e.correct;

CREATE OR REPLACE VIEW payout_distribution_overpayments AS
    SELECT id, merchant_id, subscription_id, primary_tx_hash, recipient_wallet,
           percentage_basis_points, amount_usdc_units, overpaid_usdc_units,
           split_tx_hash, status, amount_corrected_at
    FROM payout_distributions
    WHERE overpaid_usdc_units > 0;
REVOKE ALL ON payout_distribution_overpayments FROM PUBLIC, anon, authenticated;
GRANT SELECT ON payout_distribution_overpayments TO service_role;
-- migrate:down
DROP VIEW IF EXISTS payout_distribution_overpayments;
UPDATE payout_distributions
SET amount_usdc_units = original_amount_usdc_units
WHERE original_amount_usdc_units IS NOT NULL;
UPDATE payout_distributions SET status = 'failed' WHERE status = 'skipped';
ALTER TABLE payout_distributions DROP CONSTRAINT IF EXISTS payout_distributions_status_check;
ALTER TABLE payout_distributions ADD CONSTRAINT payout_distributions_status_check
    CHECK (status IN ('pending', 'submitted', 'settled', 'failed'));
DROP INDEX IF EXISTS payout_distributions_retry_idx;
ALTER TABLE payout_distributions DROP COLUMN IF EXISTS amount_corrected_at;
ALTER TABLE payout_distributions DROP COLUMN IF EXISTS overpaid_usdc_units;
ALTER TABLE payout_distributions DROP COLUMN IF EXISTS original_amount_usdc_units;
ALTER TABLE payout_distributions DROP COLUMN IF EXISTS submitted_at;
ALTER TABLE payout_distributions DROP COLUMN IF EXISTS attempts;
