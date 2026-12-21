-- Paid gift claims create prepaid subscriptions and an auditable entitlement (#547).
-- migrate:up
CREATE TABLE IF NOT EXISTS gift_pass_entitlements (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    gift_pass_code_id UUID NOT NULL UNIQUE REFERENCES gift_pass_codes(id) ON DELETE RESTRICT,
    gift_pass_batch_id UUID NOT NULL REFERENCES gift_pass_batches(id) ON DELETE RESTRICT,
    merchant_id UUID NOT NULL REFERENCES merchants(id) ON DELETE CASCADE,
    plan_id UUID NOT NULL REFERENCES plans(id) ON DELETE RESTRICT,
    subscription_id UUID NOT NULL REFERENCES subscriptions(id) ON DELETE RESTRICT,
    recipient_wallet_address VARCHAR(255) NOT NULL,
    months INTEGER NOT NULL CHECK (months BETWEEN 1 AND 120),
    amount NUMERIC NOT NULL CHECK (amount > 0),
    payment_tx_hash VARCHAR(255) NOT NULL,
    starts_at TIMESTAMPTZ NOT NULL,
    prepaid_until TIMESTAMPTZ NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS gift_pass_entitlements_subscription_idx
    ON gift_pass_entitlements (subscription_id, prepaid_until);
CREATE INDEX IF NOT EXISTS gift_pass_entitlements_wallet_idx
    ON gift_pass_entitlements (recipient_wallet_address, created_at DESC);

CREATE OR REPLACE FUNCTION claim_paid_gift_pass(p_code_hash TEXT, p_wallet TEXT)
RETURNS JSONB LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
    code_row gift_pass_codes%ROWTYPE;
    batch_row gift_pass_batches%ROWTYPE;
    plan_row plans%ROWTYPE;
    subscription_row subscriptions%ROWTYPE;
    entitlement_id UUID;
    base_date TIMESTAMPTZ;
    prepaid_until TIMESTAMPTZ;
    has_subscription BOOLEAN;
BEGIN
    IF p_wallet IS NULL OR p_wallet !~ '^G[A-Z2-7]{55}$' THEN RETURN NULL; END IF;
    SELECT * INTO code_row FROM gift_pass_codes
        WHERE code_hash = p_code_hash AND state = 'unclaimed' AND expires_at > NOW()
        FOR UPDATE;
    IF NOT FOUND THEN RETURN NULL; END IF;
    SELECT * INTO batch_row FROM gift_pass_batches
        WHERE id = code_row.batch_id AND payment_status = 'confirmed'
        FOR SHARE;
    IF NOT FOUND THEN RETURN NULL; END IF;
    SELECT * INTO plan_row FROM plans WHERE id = code_row.plan_id FOR SHARE;
    IF NOT FOUND OR plan_row.interval_seconds <= 0 OR code_row.months NOT BETWEEN 1 AND 120 THEN RETURN NULL; END IF;

    SELECT * INTO subscription_row FROM subscriptions
        WHERE plan_id = code_row.plan_id AND customer_wallet_address = p_wallet AND status <> 'cancelled'
        ORDER BY created_at DESC LIMIT 1 FOR UPDATE;
    has_subscription := FOUND;
    base_date := GREATEST(COALESCE(subscription_row.next_billing_date, NOW()), NOW());
    prepaid_until := base_date + make_interval(secs => plan_row.interval_seconds::DOUBLE PRECISION * code_row.months);

    IF has_subscription THEN
        UPDATE subscriptions SET status = 'active', next_billing_date = prepaid_until,
            retry_count = 0, dunning_status = NULL, next_dunning_retry_at = NULL, last_failure = NULL,
            metadata = COALESCE(metadata, '{}'::jsonb) || jsonb_build_object(
                'gift_pass', jsonb_build_object('code_id', code_row.id, 'months', code_row.months, 'prepaid_until', prepaid_until)
            )
            WHERE id = subscription_row.id RETURNING * INTO subscription_row;
    ELSE
        INSERT INTO subscriptions (plan_id, customer_wallet_address, status, next_billing_date, agreed_usdc_amount, metadata)
            VALUES (code_row.plan_id, p_wallet, 'active', prepaid_until, plan_row.usdc_amount,
                jsonb_build_object('gift_pass', jsonb_build_object('code_id', code_row.id, 'months', code_row.months, 'prepaid_until', prepaid_until)))
            RETURNING * INTO subscription_row;
    END IF;

    INSERT INTO gift_pass_entitlements (
        gift_pass_code_id, gift_pass_batch_id, merchant_id, plan_id, subscription_id,
        recipient_wallet_address, months, amount, payment_tx_hash, starts_at, prepaid_until
    ) VALUES (
        code_row.id, code_row.batch_id, code_row.merchant_id, code_row.plan_id, subscription_row.id,
        p_wallet, code_row.months, code_row.amount, batch_row.payment_tx_hash, base_date, prepaid_until
    ) RETURNING id INTO entitlement_id;

    UPDATE gift_pass_codes SET state = 'claimed', claimed_by_wallet = p_wallet, claimed_at = NOW()
        WHERE id = code_row.id RETURNING * INTO code_row;
    RETURN (to_jsonb(code_row) - 'code_hash') || jsonb_build_object(
        'subscription_id', subscription_row.id, 'entitlement_id', entitlement_id,
        'starts_at', base_date, 'prepaid_until', prepaid_until,
        'next_billing_date', subscription_row.next_billing_date,
        'gift_payment_tx_hash', batch_row.payment_tx_hash
    );
END;
$$;

ALTER TABLE gift_pass_entitlements ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE gift_pass_entitlements FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE gift_pass_entitlements TO service_role;
REVOKE ALL ON FUNCTION claim_paid_gift_pass(TEXT, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION claim_paid_gift_pass(TEXT, TEXT) TO service_role;

-- migrate:down
DROP FUNCTION IF EXISTS claim_paid_gift_pass(TEXT, TEXT);
DROP INDEX IF EXISTS gift_pass_entitlements_wallet_idx;
DROP INDEX IF EXISTS gift_pass_entitlements_subscription_idx;
DROP TABLE IF EXISTS gift_pass_entitlements;

CREATE OR REPLACE FUNCTION claim_paid_gift_pass(p_code_hash TEXT, p_wallet TEXT)
RETURNS JSONB LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE code_row gift_pass_codes%ROWTYPE;
BEGIN
    IF p_wallet IS NULL OR p_wallet !~ '^G[A-Z2-7]{55}$' THEN RETURN NULL; END IF;
    UPDATE gift_pass_codes c SET state = 'claimed', claimed_by_wallet = p_wallet, claimed_at = NOW()
        WHERE c.code_hash = p_code_hash AND c.state = 'unclaimed' AND c.expires_at > NOW()
          AND EXISTS (SELECT 1 FROM gift_pass_batches b WHERE b.id = c.batch_id AND b.payment_status = 'confirmed')
        RETURNING c.* INTO code_row;
    IF NOT FOUND THEN RETURN NULL; END IF;
    RETURN to_jsonb(code_row) - 'code_hash';
END;
$$;
GRANT EXECUTE ON FUNCTION claim_paid_gift_pass(TEXT, TEXT) TO service_role;
