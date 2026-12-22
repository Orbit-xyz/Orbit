-- New subscriptions wait for an on-chain vault before they become active (#498).
--
-- vault_tx_hash        the transaction that created the vault; unique, so one vault
--                      transaction backs at most one subscription
-- vault_verified_at    when the vault was verified and the subscription activated
-- vault_verification_error  last reason the check could not pass yet
--
-- redeem_coupon_subscription now creates the subscription as pending_vault and no
-- longer counts the redemption; activate_coupon_subscription does both, once.
-- Existing rows are left as they are: report active subscriptions without a vault
-- with `npm run audit:subscription-vaults`.
-- migrate:up
-- #498: on-chain vault behind each subscription
ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS vault_tx_hash VARCHAR(64);
ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS vault_verified_at TIMESTAMP WITH TIME ZONE;
ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS vault_verification_error TEXT;
-- One vault transaction backs at most one subscription
CREATE UNIQUE INDEX IF NOT EXISTS subscriptions_vault_tx_hash_idx
    ON subscriptions (LOWER(vault_tx_hash)) WHERE vault_tx_hash IS NOT NULL;
CREATE INDEX IF NOT EXISTS subscriptions_pending_vault_idx
    ON subscriptions (created_at) WHERE status = 'pending_vault';

CREATE OR REPLACE FUNCTION redeem_coupon_subscription(
    p_plan_id UUID,
    p_customer_wallet_address VARCHAR,
    p_metadata JSONB,
    p_code VARCHAR,
    p_quoted_rate NUMERIC DEFAULT NULL
) RETURNS subscriptions
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $$
DECLARE
    v_plan plans%ROWTYPE;
    v_coupon coupons%ROWTYPE;
    v_original NUMERIC;
    v_discounted NUMERIC;
    v_currency VARCHAR(8);
    v_sub subscriptions%ROWTYPE;
BEGIN
    SELECT * INTO v_plan FROM plans WHERE id = p_plan_id;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Plan not found' USING ERRCODE = 'P7503';
    END IF;
    -- Concurrent redemptions serialize on the coupon row.
    SELECT * INTO v_coupon FROM coupons
      WHERE merchant_id = v_plan.merchant_id AND code = UPPER(TRIM(p_code))
      FOR UPDATE;
    IF NOT FOUND OR NOT v_coupon.active OR
       (v_coupon.expires_at IS NOT NULL AND v_coupon.expires_at <= NOW()) THEN
        RAISE EXCEPTION 'Coupon invalid or expired' USING ERRCODE = 'P7501';
    END IF;
    IF v_coupon.max_redemptions IS NOT NULL AND
       v_coupon.redemptions_count >= v_coupon.max_redemptions THEN
        RAISE EXCEPTION 'Coupon redemption limit reached' USING ERRCODE = 'P7502';
    END IF;
    v_currency := COALESCE(v_plan.currency, 'USDC');
    IF v_currency = 'USDC' THEN
        v_original := v_plan.usdc_amount;
    ELSIF v_currency IN ('USD', 'EUR') THEN
        v_original := v_plan.price_amount;
    ELSE
        RAISE EXCEPTION 'Unsupported plan currency' USING ERRCODE = 'P7501';
    END IF;
    IF v_original IS NULL OR v_original <= 0 THEN
        RAISE EXCEPTION 'Invalid plan price' USING ERRCODE = 'P7501';
    END IF;
    v_discounted := CASE WHEN v_coupon.discount_type = 'percent' THEN
        v_original * (100 - v_coupon.discount_value) / 100
      ELSE v_original - v_coupon.discount_value END;
    v_discounted := TRUNC(v_discounted, CASE WHEN v_currency = 'USDC' THEN 0 ELSE 2 END);
    IF v_discounted <= 0 OR v_discounted >= v_original THEN
        RAISE EXCEPTION 'Discount is not valid for this plan price' USING ERRCODE = 'P7501';
    END IF;
    -- #498: the subscription waits in pending_vault until its vault is verified
    -- on-chain. The redemption is counted by activate_coupon_subscription, so a
    -- checkout without a vault never uses up a limited coupon.
    INSERT INTO subscriptions (
        plan_id, customer_wallet_address, metadata, next_billing_date, status,
        quoted_rate, coupon_id, promotion_original_amount, promotion_discounted_amount,
        promotion_currency, promotion_duration_months, promotion_expires_at,
        promotion_onchain_verified
    ) VALUES (
        p_plan_id, p_customer_wallet_address, COALESCE(p_metadata, '{}'::jsonb), NOW(), 'pending_vault',
        p_quoted_rate, v_coupon.id, v_original, v_discounted,
        v_currency, v_coupon.duration_months, NOW() + make_interval(months => v_coupon.duration_months),
        FALSE
    ) RETURNING * INTO v_sub;
    RETURN v_sub;
END;
$$;
REVOKE ALL ON FUNCTION redeem_coupon_subscription(UUID, VARCHAR, JSONB, VARCHAR, NUMERIC)
    FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION redeem_coupon_subscription(UUID, VARCHAR, JSONB, VARCHAR, NUMERIC)
    TO service_role;

-- #498: activates a coupon subscription once its vault is verified on-chain,
-- counting the coupon redemption in the same transaction. Activating twice is a
-- no-op that returns activated = false. The redemption limit is enforced here.
CREATE OR REPLACE FUNCTION activate_coupon_subscription(p_subscription_id UUID)
RETURNS JSONB
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $$
DECLARE
    v_sub subscriptions%ROWTYPE;
    v_coupon coupons%ROWTYPE;
BEGIN
    SELECT * INTO v_sub FROM subscriptions WHERE id = p_subscription_id FOR UPDATE;
    IF NOT FOUND THEN RETURN NULL; END IF;
    IF v_sub.status <> 'pending_vault' THEN
        RETURN jsonb_build_object('activated', FALSE, 'subscription', to_jsonb(v_sub));
    END IF;
    IF v_sub.coupon_id IS NOT NULL THEN
        SELECT * INTO v_coupon FROM coupons WHERE id = v_sub.coupon_id FOR UPDATE;
        IF FOUND THEN
            IF v_coupon.max_redemptions IS NOT NULL AND
               v_coupon.redemptions_count >= v_coupon.max_redemptions THEN
                RAISE EXCEPTION 'Coupon redemption limit reached' USING ERRCODE = 'P7502';
            END IF;
            UPDATE coupons SET redemptions_count = redemptions_count + 1 WHERE id = v_coupon.id;
        END IF;
    END IF;
    -- Coupon terms still need promotion_onchain_verified before discounted billing
    UPDATE subscriptions
       SET status = CASE WHEN coupon_id IS NOT NULL THEN 'pending_promo' ELSE 'active' END,
           vault_verified_at = NOW(),
           vault_verification_error = NULL
     WHERE id = p_subscription_id
     RETURNING * INTO v_sub;
    RETURN jsonb_build_object('activated', TRUE, 'subscription', to_jsonb(v_sub));
END;
$$;
REVOKE ALL ON FUNCTION activate_coupon_subscription(UUID) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION activate_coupon_subscription(UUID) TO service_role;
-- migrate:down
DROP FUNCTION IF EXISTS activate_coupon_subscription(UUID);
-- Subscriptions still waiting for a vault were never active; close them
UPDATE subscriptions SET status = 'cancelled' WHERE status = 'pending_vault';
CREATE OR REPLACE FUNCTION redeem_coupon_subscription(
    p_plan_id UUID,
    p_customer_wallet_address VARCHAR,
    p_metadata JSONB,
    p_code VARCHAR,
    p_quoted_rate NUMERIC DEFAULT NULL
) RETURNS subscriptions
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $$
DECLARE
    v_plan plans%ROWTYPE;
    v_coupon coupons%ROWTYPE;
    v_original NUMERIC;
    v_discounted NUMERIC;
    v_currency VARCHAR(8);
    v_sub subscriptions%ROWTYPE;
BEGIN
    SELECT * INTO v_plan FROM plans WHERE id = p_plan_id;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Plan not found' USING ERRCODE = 'P7503';
    END IF;
    -- Concurrent redemptions serialize on the coupon row.
    SELECT * INTO v_coupon FROM coupons
      WHERE merchant_id = v_plan.merchant_id AND code = UPPER(TRIM(p_code))
      FOR UPDATE;
    IF NOT FOUND OR NOT v_coupon.active OR
       (v_coupon.expires_at IS NOT NULL AND v_coupon.expires_at <= NOW()) THEN
        RAISE EXCEPTION 'Coupon invalid or expired' USING ERRCODE = 'P7501';
    END IF;
    IF v_coupon.max_redemptions IS NOT NULL AND
       v_coupon.redemptions_count >= v_coupon.max_redemptions THEN
        RAISE EXCEPTION 'Coupon redemption limit reached' USING ERRCODE = 'P7502';
    END IF;
    v_currency := COALESCE(v_plan.currency, 'USDC');
    IF v_currency = 'USDC' THEN
        v_original := v_plan.usdc_amount;
    ELSIF v_currency IN ('USD', 'EUR') THEN
        v_original := v_plan.price_amount;
    ELSE
        RAISE EXCEPTION 'Unsupported plan currency' USING ERRCODE = 'P7501';
    END IF;
    IF v_original IS NULL OR v_original <= 0 THEN
        RAISE EXCEPTION 'Invalid plan price' USING ERRCODE = 'P7501';
    END IF;
    v_discounted := CASE WHEN v_coupon.discount_type = 'percent' THEN
        v_original * (100 - v_coupon.discount_value) / 100
      ELSE v_original - v_coupon.discount_value END;
    v_discounted := TRUNC(v_discounted, CASE WHEN v_currency = 'USDC' THEN 0 ELSE 2 END);
    IF v_discounted <= 0 OR v_discounted >= v_original THEN
        RAISE EXCEPTION 'Discount is not valid for this plan price' USING ERRCODE = 'P7501';
    END IF;
    -- No on-chain authorization has been verified at checkout yet. The legacy
    -- contract uses a fixed vault amount, so never label a coupon checkout as
    -- an activated discounted subscription without confirming compatible terms.
    INSERT INTO subscriptions (
        plan_id, customer_wallet_address, metadata, next_billing_date, status,
        quoted_rate, coupon_id, promotion_original_amount, promotion_discounted_amount,
        promotion_currency, promotion_duration_months, promotion_expires_at,
        promotion_onchain_verified
    ) VALUES (
        p_plan_id, p_customer_wallet_address, COALESCE(p_metadata, '{}'::jsonb), NOW(), 'pending_promo',
        p_quoted_rate, v_coupon.id, v_original, v_discounted,
        v_currency, v_coupon.duration_months, NOW() + make_interval(months => v_coupon.duration_months),
        FALSE
    ) RETURNING * INTO v_sub;
    UPDATE coupons SET redemptions_count = redemptions_count + 1 WHERE id = v_coupon.id;
    RETURN v_sub;
END;
$$;
DROP INDEX IF EXISTS subscriptions_pending_vault_idx;
DROP INDEX IF EXISTS subscriptions_vault_tx_hash_idx;
ALTER TABLE subscriptions DROP COLUMN IF EXISTS vault_verification_error;
ALTER TABLE subscriptions DROP COLUMN IF EXISTS vault_verified_at;
ALTER TABLE subscriptions DROP COLUMN IF EXISTS vault_tx_hash;
