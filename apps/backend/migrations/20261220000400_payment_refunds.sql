-- #487: refunds are on-chain refund_subscriber transactions linked to the
-- payment they return money from.
--
-- A refund is 'pending' while the merchant signs it (reserving the amount until
-- expires_at), 'submitted' once a transaction hash is known, and 'confirmed'
-- only after the subscriber_refunded event was checked. 'failed' and
-- 'cancelled' refunds release their reservation. Amounts are raw token units,
-- like payment_transactions.amount_usdc_units.

-- migrate:up
CREATE TABLE IF NOT EXISTS payment_refunds (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    merchant_id UUID NOT NULL REFERENCES merchants(id) ON DELETE CASCADE,
    payment_transaction_id UUID NOT NULL REFERENCES payment_transactions(id) ON DELETE RESTRICT,
    subscription_id UUID NOT NULL REFERENCES subscriptions(id) ON DELETE RESTRICT,
    customer_wallet_address VARCHAR(255) NOT NULL,
    token_contract_id VARCHAR(64) NOT NULL,
    amount_usdc_units NUMERIC NOT NULL CHECK (amount_usdc_units > 0),
    reason TEXT,
    status VARCHAR(16) NOT NULL DEFAULT 'pending'
        CHECK (status IN ('pending', 'submitted', 'confirmed', 'failed', 'cancelled')),
    tx_hash VARCHAR(128) UNIQUE,
    failure_reason TEXT,
    expires_at TIMESTAMP WITH TIME ZONE NOT NULL,
    created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW(),
    confirmed_at TIMESTAMP WITH TIME ZONE,
    CHECK (status <> 'confirmed' OR (tx_hash IS NOT NULL AND confirmed_at IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS payment_refunds_payment_idx ON payment_refunds (payment_transaction_id, status);
CREATE INDEX IF NOT EXISTS payment_refunds_subscription_idx ON payment_refunds (subscription_id, created_at DESC);
CREATE INDEX IF NOT EXISTS payment_refunds_merchant_confirmed_idx
    ON payment_refunds (merchant_id, confirmed_at DESC) WHERE status = 'confirmed';

-- Refunds never exceed the payment. Locking the payment row serializes
-- parallel reservations, so the second one sees the first.
CREATE OR REPLACE FUNCTION payment_refunds_within_payment() RETURNS TRIGGER LANGUAGE plpgsql AS $$
DECLARE v_paid NUMERIC; v_reserved NUMERIC;
BEGIN
    IF NEW.status IN ('failed', 'cancelled') THEN RETURN NEW; END IF;
    SELECT amount_usdc_units INTO v_paid FROM payment_transactions
        WHERE id = NEW.payment_transaction_id AND merchant_id = NEW.merchant_id FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'refund_payment_not_found' USING ERRCODE = '23503';
    END IF;
    SELECT COALESCE(SUM(amount_usdc_units), 0) INTO v_reserved FROM payment_refunds
        WHERE payment_transaction_id = NEW.payment_transaction_id
          AND id <> NEW.id
          AND (status IN ('submitted', 'confirmed') OR (status = 'pending' AND expires_at > NOW()));
    IF v_reserved + NEW.amount_usdc_units > v_paid THEN
        RAISE EXCEPTION 'refund_exceeds_payment' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS payment_refunds_within_payment ON payment_refunds;
CREATE TRIGGER payment_refunds_within_payment
    BEFORE INSERT OR UPDATE OF amount_usdc_units, status, expires_at ON payment_refunds
    FOR EACH ROW EXECUTE FUNCTION payment_refunds_within_payment();

ALTER TABLE payment_refunds ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE payment_refunds FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE ON payment_refunds TO service_role;

-- Revenue analytics report confirmed refunds and the net amount.
CREATE OR REPLACE FUNCTION merchant_analytics(p_merchant_id UUID, p_from TIMESTAMPTZ, p_to TIMESTAMPTZ)
RETURNS JSONB LANGUAGE sql STABLE AS $$
    WITH settled AS (
        SELECT COUNT(*) AS payments, COALESCE(SUM((changes_after->>'amount')::NUMERIC), 0) AS amount
        FROM audit_logs WHERE merchant_id = p_merchant_id AND action = 'pull.execute'
            AND created_at >= p_from AND created_at < p_to
    ), refunded AS (
        SELECT COUNT(*) AS refunds, COALESCE(SUM(amount_usdc_units), 0) AS amount
        FROM payment_refunds WHERE merchant_id = p_merchant_id AND status = 'confirmed'
            AND confirmed_at >= p_from AND confirmed_at < p_to
    )
    SELECT jsonb_build_object(
        'activeSubscribers', (SELECT COUNT(*) FROM subscriptions s JOIN plans p ON p.id = s.plan_id
            WHERE p.merchant_id = p_merchant_id AND s.status = 'active'),
        'settledPayments', settled.payments,
        'settledAmount', settled.amount::TEXT,
        'refunds', refunded.refunds,
        'refundedAmount', refunded.amount::TEXT,
        'netAmount', (settled.amount - refunded.amount)::TEXT
    ) FROM settled, refunded;
$$;
REVOKE EXECUTE ON FUNCTION merchant_analytics(UUID, TIMESTAMPTZ, TIMESTAMPTZ) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION merchant_analytics(UUID, TIMESTAMPTZ, TIMESTAMPTZ) TO service_role;

-- migrate:down
CREATE OR REPLACE FUNCTION merchant_analytics(p_merchant_id UUID, p_from TIMESTAMPTZ, p_to TIMESTAMPTZ)
RETURNS JSONB LANGUAGE sql STABLE AS $$
    SELECT jsonb_build_object(
        'activeSubscribers', (SELECT COUNT(*) FROM subscriptions s JOIN plans p ON p.id = s.plan_id
            WHERE p.merchant_id = p_merchant_id AND s.status = 'active'),
        'settledPayments', COUNT(*),
        'settledAmount', COALESCE(SUM((changes_after->>'amount')::NUMERIC), 0)::TEXT
    ) FROM audit_logs WHERE merchant_id = p_merchant_id AND action = 'pull.execute'
        AND created_at >= p_from AND created_at < p_to;
$$;
DROP TRIGGER IF EXISTS payment_refunds_within_payment ON payment_refunds;
DROP FUNCTION IF EXISTS payment_refunds_within_payment();
DROP TABLE IF EXISTS payment_refunds;
