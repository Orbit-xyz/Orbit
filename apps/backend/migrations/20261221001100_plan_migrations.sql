-- Durable merchant campaigns and subscriber-authorized upgrades (#466).
-- migrate:up
ALTER TABLE plans ADD COLUMN IF NOT EXISTS deprecated_for_migration BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE plans ADD COLUMN IF NOT EXISTS migration_sunset_at TIMESTAMPTZ;
ALTER TABLE plans ADD COLUMN IF NOT EXISTS migration_target_plan_id UUID REFERENCES plans(id);

-- Serialize new signups with deprecation, including coupon subscription inserts.
CREATE OR REPLACE FUNCTION reject_deprecated_plan_signup()
RETURNS TRIGGER LANGUAGE plpgsql AS $$
DECLARE deprecated BOOLEAN;
BEGIN
    SELECT deprecated_for_migration INTO deprecated FROM plans WHERE id = NEW.plan_id FOR SHARE;
    IF deprecated THEN RAISE EXCEPTION 'plan_closed_for_migration' USING ERRCODE = '23514'; END IF;
    RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS reject_deprecated_plan_signup ON subscriptions;
CREATE TRIGGER reject_deprecated_plan_signup BEFORE INSERT ON subscriptions
    FOR EACH ROW EXECUTE FUNCTION reject_deprecated_plan_signup();

CREATE TABLE IF NOT EXISTS plan_migration_campaigns (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    merchant_id UUID NOT NULL REFERENCES merchants(id) ON DELETE CASCADE,
    legacy_plan_id UUID NOT NULL REFERENCES plans(id) ON DELETE RESTRICT,
    target_plan_id UUID NOT NULL REFERENCES plans(id) ON DELETE RESTRICT,
    legacy_plan_name TEXT NOT NULL,
    target_plan_name TEXT NOT NULL,
    legacy_amount_units NUMERIC NOT NULL CHECK (legacy_amount_units > 0),
    target_amount_units NUMERIC NOT NULL CHECK (target_amount_units > 0),
    effective_amount_units NUMERIC NOT NULL CHECK (effective_amount_units > 0),
    interval_seconds BIGINT NOT NULL CHECK (interval_seconds > 0),
    discount_percent INTEGER NOT NULL CHECK (discount_percent BETWEEN 0 AND 90),
    merchant_wallet VARCHAR(56) NOT NULL,
    contract_id VARCHAR(56) NOT NULL,
    token_contract_id VARCHAR(56) NOT NULL,
    network_passphrase TEXT NOT NULL,
    sunset_at TIMESTAMPTZ NOT NULL,
    status VARCHAR(16) NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'completed')),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CHECK (legacy_plan_id <> target_plan_id)
);
CREATE UNIQUE INDEX IF NOT EXISTS plan_migrations_open_legacy_idx
    ON plan_migration_campaigns (merchant_id, legacy_plan_id) WHERE status = 'active';

CREATE TABLE IF NOT EXISTS plan_migration_subscribers (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    campaign_id UUID NOT NULL REFERENCES plan_migration_campaigns(id) ON DELETE CASCADE,
    subscription_id UUID NOT NULL REFERENCES subscriptions(id) ON DELETE RESTRICT,
    wallet_address VARCHAR(56) NOT NULL,
    link_nonce UUID NOT NULL DEFAULT gen_random_uuid(),
    status VARCHAR(16) NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'migrated')),
    allowance_tx_hash CHAR(64) UNIQUE,
    vault_tx_hash CHAR(64) UNIQUE,
    migrated_at TIMESTAMPTZ,
    UNIQUE (campaign_id, subscription_id),
    CHECK (status <> 'migrated' OR (allowance_tx_hash IS NOT NULL AND vault_tx_hash IS NOT NULL AND migrated_at IS NOT NULL))
);

CREATE OR REPLACE FUNCTION create_plan_migration(
    p_merchant_id UUID, p_legacy_plan_id UUID, p_target_plan_id UUID,
    p_discount_percent INTEGER, p_sunset_at TIMESTAMPTZ,
    p_contract_id VARCHAR, p_token_id VARCHAR, p_network TEXT
) RETURNS UUID LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
    legacy plans%ROWTYPE;
    target plans%ROWTYPE;
    merchant merchants%ROWTYPE;
    v_campaign_id UUID;
    effective NUMERIC;
BEGIN
    SELECT * INTO merchant FROM merchants WHERE id = p_merchant_id;
    IF NOT FOUND THEN RAISE EXCEPTION 'merchant_not_found' USING ERRCODE = 'P0002'; END IF;
    SELECT * INTO legacy FROM plans WHERE id = p_legacy_plan_id AND merchant_id = p_merchant_id FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'legacy_plan_not_found' USING ERRCODE = 'P0002'; END IF;
    SELECT * INTO target FROM plans WHERE id = p_target_plan_id AND merchant_id = p_merchant_id FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'target_plan_not_found' USING ERRCODE = 'P0002'; END IF;
    IF p_discount_percent IS NULL OR p_sunset_at IS NULL OR legacy.id = target.id OR p_discount_percent NOT BETWEEN 0 AND 90 OR p_sunset_at <= NOW()
       OR COALESCE(legacy.currency, 'USDC') <> 'USDC' OR COALESCE(target.currency, 'USDC') <> 'USDC'
       OR legacy.usdc_amount <= 0 OR target.usdc_amount <= 0 OR target.interval_seconds <= 0
       OR trunc(legacy.usdc_amount) <> legacy.usdc_amount OR trunc(target.usdc_amount) <> target.usdc_amount
       OR target.deprecated_for_migration THEN
        RAISE EXCEPTION 'invalid_plan_migration_terms' USING ERRCODE = '23514';
    END IF;
    effective := floor(target.usdc_amount * (100 - p_discount_percent) / 100);
    IF effective <= 0 THEN RAISE EXCEPTION 'invalid_migration_amount' USING ERRCODE = '23514'; END IF;
    INSERT INTO plan_migration_campaigns (
        merchant_id, legacy_plan_id, target_plan_id, legacy_plan_name, target_plan_name,
        legacy_amount_units, target_amount_units, effective_amount_units, interval_seconds,
        discount_percent, merchant_wallet, contract_id, token_contract_id, network_passphrase, sunset_at
    ) VALUES (
        p_merchant_id, legacy.id, target.id, legacy.name, target.name,
        legacy.usdc_amount, target.usdc_amount, effective, target.interval_seconds,
        p_discount_percent, merchant.wallet_address, p_contract_id, p_token_id, p_network, p_sunset_at
    ) RETURNING id INTO v_campaign_id;
    INSERT INTO plan_migration_subscribers (campaign_id, subscription_id, wallet_address)
        SELECT v_campaign_id, s.id, s.customer_wallet_address FROM subscriptions s
        WHERE s.plan_id = legacy.id AND s.status = 'active';
    UPDATE plans SET deprecated_for_migration = TRUE, migration_sunset_at = p_sunset_at,
        migration_target_plan_id = target.id WHERE id = legacy.id;
    RETURN v_campaign_id;
END;
$$;

CREATE OR REPLACE FUNCTION confirm_plan_migration(
    p_record_id UUID, p_allowance_hash TEXT, p_vault_hash TEXT, p_next_billing_at TIMESTAMPTZ
) RETURNS BOOLEAN LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE r plan_migration_subscribers%ROWTYPE; c plan_migration_campaigns%ROWTYPE;
BEGIN
    SELECT * INTO r FROM plan_migration_subscribers WHERE id = p_record_id FOR UPDATE;
    IF NOT FOUND THEN RETURN FALSE; END IF;
    IF r.status = 'migrated' THEN
        RETURN r.allowance_tx_hash = p_allowance_hash AND r.vault_tx_hash = p_vault_hash;
    END IF;
    SELECT * INTO c FROM plan_migration_campaigns WHERE id = r.campaign_id FOR UPDATE;
    IF c.status <> 'active' OR c.sunset_at <= NOW() OR p_next_billing_at IS NULL
       OR p_allowance_hash IS NULL OR p_vault_hash IS NULL
       OR p_allowance_hash !~ '^[a-f0-9]{64}$' OR p_vault_hash !~ '^[a-f0-9]{64}$'
       OR p_allowance_hash = p_vault_hash THEN RETURN FALSE; END IF;
    UPDATE subscriptions SET plan_id = c.target_plan_id, agreed_usdc_amount = c.effective_amount_units,
        next_billing_date = p_next_billing_at
        WHERE id = r.subscription_id AND plan_id = c.legacy_plan_id
          AND customer_wallet_address = r.wallet_address AND status = 'active';
    IF NOT FOUND THEN RETURN FALSE; END IF;
    UPDATE plan_migration_subscribers SET status = 'migrated', allowance_tx_hash = p_allowance_hash,
        vault_tx_hash = p_vault_hash, migrated_at = NOW() WHERE id = r.id;
    IF NOT EXISTS (SELECT 1 FROM plan_migration_subscribers WHERE campaign_id = c.id AND status = 'pending') THEN
        UPDATE plan_migration_campaigns SET status = 'completed' WHERE id = c.id;
    END IF;
    RETURN TRUE;
END;
$$;

ALTER TABLE plan_migration_campaigns ENABLE ROW LEVEL SECURITY;
ALTER TABLE plan_migration_subscribers ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE plan_migration_campaigns, plan_migration_subscribers FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE ON plan_migration_campaigns, plan_migration_subscribers TO service_role;
REVOKE ALL ON FUNCTION create_plan_migration(UUID, UUID, UUID, INTEGER, TIMESTAMPTZ, VARCHAR, VARCHAR, TEXT),
    confirm_plan_migration(UUID, TEXT, TEXT, TIMESTAMPTZ) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION create_plan_migration(UUID, UUID, UUID, INTEGER, TIMESTAMPTZ, VARCHAR, VARCHAR, TEXT),
    confirm_plan_migration(UUID, TEXT, TEXT, TIMESTAMPTZ) TO service_role;

-- migrate:down
DROP TRIGGER IF EXISTS reject_deprecated_plan_signup ON subscriptions;
DROP FUNCTION IF EXISTS reject_deprecated_plan_signup();
DROP FUNCTION IF EXISTS confirm_plan_migration(UUID, TEXT, TEXT, TIMESTAMPTZ);
DROP FUNCTION IF EXISTS create_plan_migration(UUID, UUID, UUID, INTEGER, TIMESTAMPTZ, VARCHAR, VARCHAR, TEXT);
DROP TABLE IF EXISTS plan_migration_subscribers;
DROP TABLE IF EXISTS plan_migration_campaigns;
ALTER TABLE plans DROP COLUMN IF EXISTS migration_target_plan_id;
ALTER TABLE plans DROP COLUMN IF EXISTS migration_sunset_at;
ALTER TABLE plans DROP COLUMN IF EXISTS deprecated_for_migration;
