-- Orbit MVP Database Schema

-- 1. Merchants Table
-- Stores the SaaS founders/businesses using Orbit
CREATE TABLE merchants (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    wallet_address VARCHAR(255) NOT NULL UNIQUE,
    name VARCHAR(255) NOT NULL,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
);

-- 2. Plans Table
-- Stores the pricing tiers created by the merchant (e.g., "Pro Plan - 29 USDC/month")
CREATE TABLE plans (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    merchant_id UUID NOT NULL REFERENCES merchants(id) ON DELETE CASCADE,
    name VARCHAR(255) NOT NULL,
    usdc_amount NUMERIC NOT NULL, -- Storing as numeric to handle large Stellar numbers without precision loss
    interval_seconds BIGINT NOT NULL, -- e.g., 2592000 for 30 days
    created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
);

-- 3. Subscriptions Table
-- Stores the customers who have subscribed to a specific plan
CREATE TABLE subscriptions (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    plan_id UUID NOT NULL REFERENCES plans(id) ON DELETE RESTRICT,
    customer_wallet_address VARCHAR(255) NOT NULL,
    status VARCHAR(50) NOT NULL DEFAULT 'active', -- 'active', 'cancelled', 'past_due'
    next_billing_date TIMESTAMP WITH TIME ZONE NOT NULL,
    retry_count INTEGER NOT NULL DEFAULT 0,
    next_dunning_retry_at TIMESTAMP WITH TIME ZONE,
    dunning_status VARCHAR(50) DEFAULT NULL, -- 'pending', 'in_progress', 'exhausted', 'recovered'
    metadata JSONB DEFAULT '{}'::jsonb,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
    
    -- Ensure a customer can't accidentally subscribe to the exact same plan twice concurrently
    UNIQUE(plan_id, customer_wallet_address)
);

-- 4. Idempotency Keys Table
-- Stores the outcome of mutating requests sent with an Idempotency-Key header so
-- that client retries replay the original response instead of re-executing it.
-- Keys are scoped per merchant and expire after a TTL (24 hours by default).
-- merchant_id is NOT NULL because UNIQUE(merchant_id, key) treats NULLs as
-- distinct, which would silently disable deduplication.
CREATE TABLE idempotency_keys (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    key VARCHAR(255) NOT NULL,
    merchant_id UUID NOT NULL REFERENCES merchants(id) ON DELETE CASCADE,
    request_path VARCHAR(255) NOT NULL,
    request_hash VARCHAR(64) NOT NULL, -- SHA-256 hex of the canonicalized request body
    status VARCHAR(50) NOT NULL CHECK (status IN ('in_progress', 'completed', 'failed')),
    response_code INTEGER,
    response_body JSONB,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(), -- last claim/finalize; used to detect abandoned in_progress claims
    expires_at TIMESTAMP WITH TIME ZONE NOT NULL,

    UNIQUE(merchant_id, key)
);

CREATE INDEX idempotency_keys_expires_at_idx ON idempotency_keys (expires_at);

-- 5. Billing Locks Table
-- Lease-based mutex that serializes billing operations (pull preparation and
-- submission) per subscription. A lease that is never released (e.g. the API
-- process crashed) becomes available again once locked_until passes.
CREATE TABLE billing_locks (
    subscription_id UUID PRIMARY KEY REFERENCES subscriptions(id) ON DELETE CASCADE,
    lock_token UUID NOT NULL,
    locked_until TIMESTAMP WITH TIME ZONE NOT NULL,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
);

-- Cross-instance lease for scheduled backend workers.
CREATE TABLE background_worker_locks (
    worker_name TEXT PRIMARY KEY,
    lock_token UUID NOT NULL,
    locked_until TIMESTAMP WITH TIME ZONE NOT NULL,
    updated_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW()
);

-- 6. API Keys Table
-- Merchant API credentials. Keys are formatted orb_<live|test>_<64 hex chars>; only
-- the SHA-256 hex digest of the full key is stored, the secret itself is shown to the
-- merchant once at creation. key_prefix (e.g. orb_live_71c2) identifies a key in the
-- dashboard without revealing it. A key is active while revoked_at IS NULL.
CREATE TABLE api_keys (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    merchant_id UUID NOT NULL REFERENCES merchants(id) ON DELETE CASCADE,
    name VARCHAR(255) NOT NULL,
    key_prefix VARCHAR(16) NOT NULL,
    key_hash VARCHAR(64) NOT NULL CHECK (key_hash ~ '^[0-9a-f]{64}$'),
    environment VARCHAR(20) NOT NULL CHECK (environment IN ('live', 'test')),
    last_used_at TIMESTAMP WITH TIME ZONE,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
    revoked_at TIMESTAMP WITH TIME ZONE
);

-- Authentication looks keys up by hash; hashes of random 256-bit secrets never collide
CREATE UNIQUE INDEX api_keys_key_hash_idx ON api_keys (key_hash);
CREATE INDEX api_keys_merchant_id_idx ON api_keys (merchant_id);

-- Multi-tenant organization boundary and wallet-bound role membership (#68).
CREATE TABLE organizations (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    merchant_id UUID NOT NULL UNIQUE REFERENCES merchants(id) ON DELETE CASCADE,
    name VARCHAR(255) NOT NULL,
    slug VARCHAR(80) NOT NULL UNIQUE CHECK (slug ~ '^[a-z0-9]+(-[a-z0-9]+)*$'),
    created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW()
);
CREATE TABLE organization_members (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    wallet_address VARCHAR(255) NOT NULL,
    role VARCHAR(16) NOT NULL CHECK (role IN ('owner', 'admin', 'developer', 'viewer')),
    created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW(),
    UNIQUE (organization_id, wallet_address)
);
CREATE INDEX organization_members_org_role_idx ON organization_members (organization_id, role);
ALTER TABLE api_keys ADD COLUMN IF NOT EXISTS organization_member_wallet VARCHAR(255);
ALTER TABLE api_keys ADD COLUMN IF NOT EXISTS organization_id UUID REFERENCES organizations(id) ON DELETE CASCADE;
CREATE INDEX IF NOT EXISTS api_keys_member_idx ON api_keys (merchant_id, organization_member_wallet) WHERE organization_member_wallet IS NOT NULL;
ALTER TABLE organizations ENABLE ROW LEVEL SECURITY;
ALTER TABLE organization_members ENABLE ROW LEVEL SECURITY;

-- 7. Audit Logs Table
-- Immutable audit records for financial mutations and administrative actions
CREATE TABLE audit_logs (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    merchant_id UUID REFERENCES merchants(id) ON DELETE CASCADE,
    actor_address VARCHAR(255),
    action VARCHAR(100) NOT NULL,
    resource_type VARCHAR(100) NOT NULL,
    resource_id VARCHAR(255),
    ip_address VARCHAR(100),
    changes_before JSONB,
    changes_after JSONB,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
);

CREATE INDEX audit_logs_merchant_id_idx ON audit_logs (merchant_id);
CREATE INDEX audit_logs_created_at_idx ON audit_logs (created_at DESC);
CREATE INDEX audit_logs_action_idx ON audit_logs (action);

-- 8. Webhook Endpoints Table
-- Merchant configured destination URLs for event notifications
CREATE TABLE webhooks (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    merchant_id UUID NOT NULL REFERENCES merchants(id) ON DELETE CASCADE,
    url TEXT NOT NULL,
    signing_secret VARCHAR(255) NOT NULL,
    events JSONB NOT NULL DEFAULT '["*"]'::jsonb,
    active BOOLEAN NOT NULL DEFAULT true,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
);

CREATE INDEX webhooks_merchant_id_idx ON webhooks (merchant_id);

-- 9. Webhook Deliveries Table
-- Dispatched webhook events, HTTP response status codes, and attempt payloads
CREATE TABLE webhook_deliveries (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    webhook_id UUID REFERENCES webhooks(id) ON DELETE CASCADE,
    merchant_id UUID NOT NULL REFERENCES merchants(id) ON DELETE CASCADE,
    event_type VARCHAR(100) NOT NULL,
    payload JSONB NOT NULL,
    request_headers JSONB,
    response_status INTEGER,
    response_body TEXT,
    attempt_count INTEGER NOT NULL DEFAULT 1,
    status VARCHAR(50) NOT NULL DEFAULT 'success', -- 'success', 'failed'
    created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
);

CREATE INDEX webhook_deliveries_merchant_id_idx ON webhook_deliveries (merchant_id);
CREATE INDEX webhook_deliveries_webhook_id_idx ON webhook_deliveries (webhook_id);
CREATE INDEX webhook_deliveries_created_at_idx ON webhook_deliveries (created_at DESC);

-- 10. Reconciliation State Table
-- Progress markers for the ledger reconciliation worker (reconciliation.js). The
-- 'soroban_events' row stores the getEvents cursor so a restarted worker resumes
-- where it stopped instead of rescanning the RPC retention window.
-- Backend-only: RLS with no policies denies anon/authenticated access.
CREATE TABLE reconciliation_state (
    id VARCHAR(64) PRIMARY KEY,
    event_cursor TEXT,
    last_ledger BIGINT,
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
);
ALTER TABLE reconciliation_state ENABLE ROW LEVEL SECURITY;

-- Secret rotation retains the previous key until in-flight deliveries expire.
ALTER TABLE webhooks ADD COLUMN IF NOT EXISTS previous_signing_secret VARCHAR(255);
ALTER TABLE webhooks ADD COLUMN IF NOT EXISTS secret_rotated_at TIMESTAMP WITH TIME ZONE;

CREATE TABLE IF NOT EXISTS tax_transactions (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    merchant_id UUID NOT NULL REFERENCES merchants(id) ON DELETE CASCADE,
    recipient_wallet VARCHAR(255) NOT NULL,
    amount NUMERIC NOT NULL,
    currency VARCHAR(32) NOT NULL,
    tax_type VARCHAR(32) NOT NULL DEFAULT '1099',
    created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS tax_transactions_merchant_date_idx ON tax_transactions (merchant_id, created_at);

-- #76: immutable on-chain settlement ledger, keyed on transaction hash to
-- prevent duplicate export rows on idempotent retries. Amounts are raw USDC
-- token units and never reconstructed from mutable plan prices.
CREATE TABLE IF NOT EXISTS payment_transactions (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    merchant_id UUID NOT NULL REFERENCES merchants(id) ON DELETE CASCADE,
    subscription_id UUID NOT NULL REFERENCES subscriptions(id) ON DELETE RESTRICT,
    plan_id UUID NOT NULL REFERENCES plans(id) ON DELETE RESTRICT,
    customer_wallet_address VARCHAR(255) NOT NULL,
    amount_usdc_units NUMERIC NOT NULL CHECK (amount_usdc_units >= 0),
    status VARCHAR(32) NOT NULL DEFAULT 'settled' CHECK (status IN ('settled')),
    tx_hash VARCHAR(128) NOT NULL UNIQUE,
    settled_at TIMESTAMP WITH TIME ZONE NOT NULL
);
CREATE INDEX IF NOT EXISTS payment_transactions_merchant_date_idx
    ON payment_transactions (merchant_id, settled_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS payment_transactions_merchant_plan_idx
    ON payment_transactions (merchant_id, plan_id, settled_at DESC);
ALTER TABLE payment_transactions ENABLE ROW LEVEL SECURITY;

-- Verifiable PDF receipt for each immutable payment settlement (#69).
CREATE TABLE IF NOT EXISTS invoices (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    merchant_id UUID NOT NULL REFERENCES merchants(id) ON DELETE CASCADE,
    payment_transaction_id UUID NOT NULL UNIQUE REFERENCES payment_transactions(id) ON DELETE RESTRICT,
    subscription_id UUID NOT NULL REFERENCES subscriptions(id) ON DELETE RESTRICT,
    invoice_number VARCHAR(32) NOT NULL UNIQUE,
    status VARCHAR(16) NOT NULL DEFAULT 'processing' CHECK (status IN ('processing', 'ready', 'failed')),
    transaction_hash VARCHAR(128) NOT NULL,
    ledger_sequence BIGINT,
    settled_at TIMESTAMP WITH TIME ZONE NOT NULL,
    storage_bucket VARCHAR(128),
    storage_path TEXT,
    failure_reason TEXT,
    generated_at TIMESTAMP WITH TIME ZONE,
    created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS invoices_merchant_settled_idx ON invoices (merchant_id, settled_at DESC);
CREATE INDEX IF NOT EXISTS invoices_subscription_settled_idx ON invoices (subscription_id, settled_at DESC);
ALTER TABLE invoices ENABLE ROW LEVEL SECURITY;

CREATE TABLE IF NOT EXISTS signing_sessions (
    id UUID PRIMARY KEY,
    merchant_id UUID NOT NULL REFERENCES merchants(id) ON DELETE CASCADE,
    xdr TEXT NOT NULL,
    required_signers INTEGER NOT NULL CHECK (required_signers > 0),
    signatures JSONB NOT NULL DEFAULT '{}'::jsonb,
    status VARCHAR(32) NOT NULL DEFAULT 'pending',
    expires_at TIMESTAMP WITH TIME ZONE NOT NULL,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS signing_sessions_merchant_status_idx ON signing_sessions (merchant_id, status);
ALTER TABLE webhook_deliveries ADD COLUMN IF NOT EXISTS next_retry_at TIMESTAMP WITH TIME ZONE;

-- Fiat-denominated plans & exchange rate oracle cache (#96)
--
-- Plans are priced either directly in USDC (raw token units in usdc_amount)
-- or in a supported fiat currency (currency + price_amount). Fiat plans are
-- converted to raw USDC units at the moment of pull using the newest cached
-- oracle rate, guarded by the subscription's quoted_rate slippage limit.
ALTER TABLE plans ADD COLUMN IF NOT EXISTS currency VARCHAR(8) NOT NULL DEFAULT 'USDC'
    CHECK (currency IN ('USDC', 'USD', 'EUR'));
ALTER TABLE plans ADD COLUMN IF NOT EXISTS price_amount NUMERIC CHECK (price_amount > 0);

-- Fiat->USDC rate quoted when the subscription was created; the pull flow
-- rejects settlements whose live rate drifted more than 2% from this quote.
ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS quoted_rate NUMERIC;

-- Timestamped historical exchange rate cache written by the oracle worker.
-- One row per sync per pair; readers always take the newest row per base.
CREATE TABLE IF NOT EXISTS exchange_rates (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    base_currency VARCHAR(8) NOT NULL,
    quote_currency VARCHAR(8) NOT NULL DEFAULT 'USDC',
    rate NUMERIC NOT NULL CHECK (rate > 0),
    source VARCHAR(32) NOT NULL,
    fetched_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW(),
    created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS exchange_rates_pair_fetched_at_idx
    ON exchange_rates (base_currency, quote_currency, fetched_at DESC);
-- Backend-only: service role bypasses RLS, no public policy is defined.
ALTER TABLE exchange_rates ENABLE ROW LEVEL SECURITY;

-- 11. Tax Transactions Table
-- {"claimed": false, "record": ...} with the existing record otherwise.
-- An existing record is taken over only when it has expired, or when it belongs to
-- the same request (path + body hash) and either failed or was abandoned
-- in_progress for longer than p_in_progress_timeout_seconds.
CREATE OR REPLACE FUNCTION claim_idempotency_key(
    p_merchant_id UUID,
    p_key VARCHAR,
    p_request_path VARCHAR,
    p_request_hash VARCHAR,
    p_ttl_seconds INTEGER,
    p_in_progress_timeout_seconds INTEGER
) RETURNS JSONB
LANGUAGE plpgsql
AS $$
DECLARE
    v_record idempotency_keys;
BEGIN
    INSERT INTO idempotency_keys (key, merchant_id, request_path, request_hash, status, expires_at)
    VALUES (p_key, p_merchant_id, p_request_path, p_request_hash, 'in_progress', NOW() + make_interval(secs => p_ttl_seconds))
    ON CONFLICT (merchant_id, key) DO UPDATE
        SET request_path = EXCLUDED.request_path,
            request_hash = EXCLUDED.request_hash,
            status = 'in_progress',
            response_code = NULL,
            response_body = NULL,
            created_at = CASE WHEN idempotency_keys.expires_at <= NOW() THEN NOW() ELSE idempotency_keys.created_at END,
            updated_at = NOW(),
            expires_at = EXCLUDED.expires_at
        WHERE idempotency_keys.expires_at <= NOW()
           OR (
                idempotency_keys.request_path = EXCLUDED.request_path
                AND idempotency_keys.request_hash = EXCLUDED.request_hash
                AND (
                    idempotency_keys.status = 'failed'
                    OR (
                        idempotency_keys.status = 'in_progress'
                        AND idempotency_keys.updated_at <= NOW() - make_interval(secs => p_in_progress_timeout_seconds)
                    )
                )
           )
    RETURNING * INTO v_record;

    IF FOUND THEN
        RETURN jsonb_build_object('claimed', true, 'record', to_jsonb(v_record));
    END IF;

    SELECT * INTO v_record
    FROM idempotency_keys
    WHERE merchant_id = p_merchant_id AND key = p_key;

    RETURN jsonb_build_object('claimed', false, 'record', to_jsonb(v_record));
END;
$$;

-- Acquires the billing lease for a subscription. Returns true when acquired,
-- false when another holder's lease is still live.
CREATE OR REPLACE FUNCTION acquire_billing_lock(
    p_subscription_id UUID,
    p_lock_token UUID,
    p_ttl_seconds INTEGER
) RETURNS BOOLEAN
LANGUAGE plpgsql
AS $$
BEGIN
    INSERT INTO billing_locks (subscription_id, lock_token, locked_until)
    VALUES (p_subscription_id, p_lock_token, NOW() + make_interval(secs => p_ttl_seconds))
    ON CONFLICT (subscription_id) DO UPDATE
        SET lock_token = EXCLUDED.lock_token,
            locked_until = EXCLUDED.locked_until,
            created_at = NOW()
        WHERE billing_locks.locked_until <= NOW();

    RETURN FOUND;
END;
$$;

-- Releases the billing lease, but only if the caller still holds it.
CREATE OR REPLACE FUNCTION release_billing_lock(
    p_subscription_id UUID,
    p_lock_token UUID
) RETURNS BOOLEAN
LANGUAGE plpgsql
AS $$
BEGIN
    DELETE FROM billing_locks
    WHERE subscription_id = p_subscription_id AND lock_token = p_lock_token;

    RETURN FOUND;
END;
$$;

-- Acquires a lease for one named background worker across all API instances.
CREATE OR REPLACE FUNCTION acquire_background_worker_lock(
    p_worker_name TEXT,
    p_lock_token UUID,
    p_ttl_seconds INTEGER
) RETURNS BOOLEAN
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $$
DECLARE
    v_acquired BOOLEAN;
BEGIN
    INSERT INTO background_worker_locks (worker_name, lock_token, locked_until)
    VALUES (p_worker_name, p_lock_token, NOW() + make_interval(secs => GREATEST(p_ttl_seconds, 1)))
    ON CONFLICT (worker_name) DO UPDATE
        SET lock_token = EXCLUDED.lock_token,
            locked_until = EXCLUDED.locked_until,
            updated_at = NOW()
        WHERE background_worker_locks.locked_until <= NOW()
    RETURNING TRUE INTO v_acquired;

    RETURN COALESCE(v_acquired, FALSE);
END;
$$;

CREATE OR REPLACE FUNCTION renew_background_worker_lock(
    p_worker_name TEXT,
    p_lock_token UUID,
    p_ttl_seconds INTEGER
) RETURNS BOOLEAN
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $$
BEGIN
    UPDATE background_worker_locks
       SET locked_until = NOW() + make_interval(secs => GREATEST(p_ttl_seconds, 1)),
           updated_at = NOW()
     WHERE worker_name = p_worker_name
       AND lock_token = p_lock_token
       AND locked_until > NOW();

    RETURN FOUND;
END;
$$;

CREATE OR REPLACE FUNCTION release_background_worker_lock(
    p_worker_name TEXT,
    p_lock_token UUID
) RETURNS BOOLEAN
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $$
BEGIN
    DELETE FROM background_worker_locks
     WHERE worker_name = p_worker_name
       AND lock_token = p_lock_token;

    RETURN FOUND;
END;
$$;

-- Housekeeping: delete expired idempotency keys and stale billing leases.
-- Schedule with pg_cron, e.g. SELECT cron.schedule('purge-idempotency', '0 * * * *', 'SELECT purge_expired_idempotency_keys()');
CREATE OR REPLACE FUNCTION purge_expired_idempotency_keys() RETURNS INTEGER
LANGUAGE plpgsql
AS $$
DECLARE
    v_deleted INTEGER;
BEGIN
    DELETE FROM idempotency_keys WHERE expires_at <= NOW();
    GET DIAGNOSTICS v_deleted = ROW_COUNT;
    DELETE FROM billing_locks WHERE locked_until <= NOW();
    RETURN v_deleted;
END;
$$;

-- These functions are backend-only: Postgres grants EXECUTE to PUBLIC by default
-- and Supabase additionally grants it to anon/authenticated.
REVOKE EXECUTE ON FUNCTION claim_idempotency_key(UUID, VARCHAR, VARCHAR, VARCHAR, INTEGER, INTEGER) FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION acquire_billing_lock(UUID, UUID, INTEGER) FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION release_billing_lock(UUID, UUID) FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION acquire_background_worker_lock(TEXT, UUID, INTEGER) FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION renew_background_worker_lock(TEXT, UUID, INTEGER) FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION release_background_worker_lock(TEXT, UUID) FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION purge_expired_idempotency_keys() FROM PUBLIC, anon, authenticated;

-- 11. Relayer Fee Usage Table
-- Daily network fees (in stroops) the Orbit relayer has sponsored per merchant, used to
-- enforce RELAYER_DAILY_FEE_LIMIT_STROOPS. Days are UTC. fee_stroops holds the fee
-- reserved before submission, corrected to the fee actually charged once confirmed.
CREATE TABLE relayer_fee_usage (
    merchant_id UUID NOT NULL REFERENCES merchants(id) ON DELETE CASCADE,
    usage_date DATE NOT NULL,
    fee_stroops BIGINT NOT NULL DEFAULT 0 CHECK (fee_stroops >= 0),
    tx_count INTEGER NOT NULL DEFAULT 0,
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),

    PRIMARY KEY (merchant_id, usage_date)
);

-- Atomically books p_amount against today's budget. Returns the usage date it was booked
-- against, or NULL when it would take the merchant over p_daily_limit.
CREATE OR REPLACE FUNCTION reserve_relayer_fee(
    p_merchant_id UUID,
    p_amount BIGINT,
    p_daily_limit BIGINT
) RETURNS DATE
LANGUAGE plpgsql
AS $$
DECLARE
    v_usage_date DATE := (NOW() AT TIME ZONE 'UTC')::DATE;
BEGIN
    IF p_amount > p_daily_limit THEN
        RETURN NULL;
    END IF;

    INSERT INTO relayer_fee_usage (merchant_id, usage_date, fee_stroops)
    VALUES (p_merchant_id, v_usage_date, p_amount)
    ON CONFLICT (merchant_id, usage_date) DO UPDATE
        SET fee_stroops = relayer_fee_usage.fee_stroops + EXCLUDED.fee_stroops,
            updated_at = NOW()
        WHERE relayer_fee_usage.fee_stroops + EXCLUDED.fee_stroops <= p_daily_limit;

    IF FOUND THEN
        RETURN v_usage_date;
    END IF;
    RETURN NULL;
END;
$$;

-- Corrects a booking: refunds an unsubmitted reservation or settles it to the charged fee.
CREATE OR REPLACE FUNCTION adjust_relayer_fee(
    p_merchant_id UUID,
    p_usage_date DATE,
    p_fee_delta BIGINT,
    p_tx_delta INTEGER
) RETURNS VOID
LANGUAGE plpgsql
AS $$
BEGIN
    UPDATE relayer_fee_usage
    SET fee_stroops = GREATEST(0, fee_stroops + p_fee_delta),
        tx_count = tx_count + p_tx_delta,
        updated_at = NOW()
    WHERE merchant_id = p_merchant_id AND usage_date = p_usage_date;
END;
$$;

REVOKE EXECUTE ON FUNCTION reserve_relayer_fee(UUID, BIGINT, BIGINT) FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION adjust_relayer_fee(UUID, DATE, BIGINT, INTEGER) FROM PUBLIC, anon, authenticated;

-- Backend-only: RLS with no policies denies anon/authenticated access.
ALTER TABLE relayer_fee_usage ENABLE ROW LEVEL SECURITY;

-- ==============================================================================
-- Row Level Security (RLS) Configuration
-- ==============================================================================
--
-- Security Model:
-- 1. The backend Express API connects using SUPABASE_SERVICE_ROLE_KEY, which
--    inherently bypasses RLS in PostgreSQL / Supabase.
-- 2. Direct client access using the public anon key is strictly read-only and
--    limited to what the public checkout flow requires (reading plans and
--    associated merchant names and wallet addresses).
-- 3. All table mutations (INSERT, UPDATE, DELETE) across all tables are forbidden
--    to anon/public clients and must be executed through the backend.
-- 4. The subscriptions table has NO public policies defined, enforcing default-deny
--    for the anon key (preventing any direct listing or modification of subscriber data).

ALTER TABLE merchants ENABLE ROW LEVEL SECURITY;
ALTER TABLE plans ENABLE ROW LEVEL SECURITY;
ALTER TABLE subscriptions ENABLE ROW LEVEL SECURITY;
ALTER TABLE idempotency_keys ENABLE ROW LEVEL SECURITY;
ALTER TABLE billing_locks ENABLE ROW LEVEL SECURITY;
ALTER TABLE background_worker_locks ENABLE ROW LEVEL SECURITY;
ALTER TABLE api_keys ENABLE ROW LEVEL SECURITY;
ALTER TABLE audit_logs ENABLE ROW LEVEL SECURITY;
ALTER TABLE webhooks ENABLE ROW LEVEL SECURITY;
ALTER TABLE webhook_deliveries ENABLE ROW LEVEL SECURITY;

-- Public checkout read access for plans and merchant public identifiers
CREATE POLICY "Allow public read access to merchants for checkout"
    ON merchants FOR SELECT
    USING (true);

CREATE POLICY "Allow public read access to plans for checkout"
    ON plans FOR SELECT
    USING (true);

-- Allow public read access to invoices for checkout verification
CREATE POLICY "Allow public read access to invoices for verification"
    ON invoices FOR SELECT
    USING (true);

-- No public policies for subscriptions, idempotency_keys, billing_locks, api_keys, audit_logs, webhooks, or webhook_deliveries:
-- default-deny prevents anon key access.
-- No open INSERT or UPDATE policies: all mutations require backend service role.

-- Issue #74: backend-only customer portal wallet sign-in and session revocation.
-- Execute with a DB migration tool in environments with existing deployments.
CREATE TABLE IF NOT EXISTS customer_portal_challenges (
    id UUID PRIMARY KEY,
    wallet_address VARCHAR(56) NOT NULL,
    message TEXT NOT NULL,
    expires_at TIMESTAMPTZ NOT NULL,
    used_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS portal_challenges_expiry_idx
    ON customer_portal_challenges (expires_at);
CREATE TABLE IF NOT EXISTS customer_portal_sessions (
    id UUID PRIMARY KEY,
    wallet_address VARCHAR(56) NOT NULL,
    expires_at TIMESTAMPTZ NOT NULL,
    revoked_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS portal_sessions_wallet_idx
    ON customer_portal_sessions (wallet_address, expires_at);

-- A receipt is only formed from a confirmed pull.execute audit event.
-- The wallet predicate is applied in the view before pagination by backend queries.
-- Do not claim an exact amount: old audit entries do not contain a verified amount.
CREATE OR REPLACE VIEW customer_portal_receipts WITH (security_invoker = true) AS
SELECT a.id, s.id AS subscription_id, s.customer_wallet_address,
       p.name AS plan_name, m.name AS merchant_name,
       a.created_at, a.changes_after->>'txHash' AS tx_hash
FROM audit_logs AS a
JOIN subscriptions AS s ON a.resource_id = s.id::text
JOIN plans AS p ON s.plan_id = p.id
JOIN merchants AS m ON p.merchant_id = m.id
WHERE a.action = 'pull.execute'
  AND a.changes_after->>'txHash' IS NOT NULL;

ALTER TABLE customer_portal_challenges ENABLE ROW LEVEL SECURITY;
ALTER TABLE customer_portal_sessions ENABLE ROW LEVEL SECURITY;
-- Backend service-role only: the view must never bypass subscription RLS
-- for anon users or leak transaction history through a public endpoint.
REVOKE ALL ON TABLE customer_portal_challenges FROM PUBLIC, anon, authenticated;
REVOKE ALL ON TABLE customer_portal_sessions FROM PUBLIC, anon, authenticated;
REVOKE ALL ON TABLE customer_portal_receipts FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON customer_portal_challenges TO service_role;
GRANT SELECT, INSERT, UPDATE, DELETE ON customer_portal_sessions TO service_role;
GRANT SELECT ON customer_portal_receipts TO service_role;
-- Optional housekeeping job: periodically DELETE expired rows.


-- Issue #75: append after existing schema.sql (fiat plan columns are already defined).
-- Application coupon values are in the plan's denomination:
-- USDC plans use raw 7-decimal token units; USD/EUR plans use major fiat units.
CREATE TABLE IF NOT EXISTS coupons (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    merchant_id UUID NOT NULL REFERENCES merchants(id) ON DELETE CASCADE,
    code VARCHAR(32) NOT NULL CHECK (code ~ '^[A-Z0-9_-]{3,32}$'),
    discount_type VARCHAR(16) NOT NULL CHECK (discount_type IN ('percent', 'amount')),
    discount_value NUMERIC NOT NULL CHECK (discount_value > 0),
    duration_months INTEGER NOT NULL DEFAULT 1 CHECK (duration_months BETWEEN 1 AND 120),
    max_redemptions INTEGER CHECK (max_redemptions IS NULL OR max_redemptions > 0),
    redemptions_count INTEGER NOT NULL DEFAULT 0 CHECK (redemptions_count >= 0),
    expires_at TIMESTAMP WITH TIME ZONE,
    active BOOLEAN NOT NULL DEFAULT TRUE,
    created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW(),
    CONSTRAINT coupons_percent_cap CHECK (discount_type <> 'percent' OR discount_value <= 99),
    CONSTRAINT coupons_limit_floor CHECK (max_redemptions IS NULL OR max_redemptions >= redemptions_count)
);
CREATE UNIQUE INDEX IF NOT EXISTS coupons_merchant_code_idx ON coupons (merchant_id, code);
CREATE INDEX IF NOT EXISTS coupons_expiry_idx ON coupons (expires_at);
ALTER TABLE coupons ENABLE ROW LEVEL SECURITY;
-- No public RLS policies: merchant access is enforced through backend API keys.

ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS coupon_id UUID REFERENCES coupons(id) ON DELETE SET NULL;
ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS promotion_original_amount NUMERIC;
ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS promotion_discounted_amount NUMERIC;
ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS promotion_currency VARCHAR(8);
ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS promotion_duration_months INTEGER;
ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS promotion_expires_at TIMESTAMP WITH TIME ZONE;
ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS promotion_onchain_verified BOOLEAN NOT NULL DEFAULT FALSE;

-- Atomic redemption: coupon is locked for the full transaction, and insertion
-- and redemption-count increment roll back together on duplicate subscription.
-- Call through the backend using the Supabase service role only.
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

-- 101-ledger-checkpoints.sql
-- Apply once to existing Supabase projects before enabling the indexer.
CREATE TABLE IF NOT EXISTS ledger_checkpoints (
    stream_id TEXT PRIMARY KEY,
    last_processed_ledger_sequence BIGINT NOT NULL CHECK (last_processed_ledger_sequence >= 0),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE TABLE IF NOT EXISTS contract_events (
    stream_id TEXT NOT NULL REFERENCES ledger_checkpoints(stream_id),
    id TEXT NOT NULL,
    ledger_sequence BIGINT NOT NULL,
    transaction_hash TEXT NOT NULL,
    contract_id TEXT NOT NULL,
    event_name TEXT NOT NULL,
    merchant_address TEXT,
    topics JSONB NOT NULL,
    value JSONB NOT NULL,
    closed_at TIMESTAMPTZ NOT NULL,
    PRIMARY KEY (stream_id, id)
);
CREATE INDEX IF NOT EXISTS contract_events_merchant_ledger_idx ON contract_events (merchant_address, ledger_sequence);
ALTER TABLE ledger_checkpoints ENABLE ROW LEVEL SECURITY;
ALTER TABLE contract_events ENABLE ROW LEVEL SECURITY;

CREATE OR REPLACE FUNCTION commit_ledger_batch(
    p_stream_id TEXT, p_expected_sequence BIGINT, p_last_sequence BIGINT, p_events JSONB
) RETURNS VOID LANGUAGE plpgsql AS $$
DECLARE v_saved BIGINT;
BEGIN
    IF p_expected_sequence < 0 OR p_last_sequence <= p_expected_sequence THEN
        RAISE EXCEPTION 'Invalid checkpoint range';
    END IF;
    INSERT INTO ledger_checkpoints (stream_id, last_processed_ledger_sequence)
        VALUES (p_stream_id, p_expected_sequence) ON CONFLICT DO NOTHING;
    SELECT last_processed_ledger_sequence INTO v_saved FROM ledger_checkpoints
        WHERE stream_id = p_stream_id FOR UPDATE;
    IF v_saved <> p_expected_sequence THEN
        RAISE EXCEPTION 'Checkpoint changed; reload before retrying';
    END IF;
    IF EXISTS (SELECT 1 FROM jsonb_array_elements(p_events) e
        WHERE (e->>'ledger_sequence')::BIGINT <= p_expected_sequence
           OR (e->>'ledger_sequence')::BIGINT > p_last_sequence) THEN
        RAISE EXCEPTION 'Event outside checkpoint range';
    END IF;
    INSERT INTO contract_events (stream_id, id, ledger_sequence, transaction_hash,
        contract_id, event_name, merchant_address, topics, value, closed_at)
    SELECT p_stream_id, e.id, e.ledger_sequence, e.transaction_hash, e.contract_id,
        e.event_name, e.merchant_address, e.topics, e.value, e.closed_at
    FROM jsonb_to_recordset(p_events) AS e(id TEXT, ledger_sequence BIGINT,
        transaction_hash TEXT, contract_id TEXT, event_name TEXT, merchant_address TEXT,
        topics JSONB, value JSONB, closed_at TIMESTAMPTZ)
    ON CONFLICT (stream_id, id) DO NOTHING;
    UPDATE ledger_checkpoints SET last_processed_ledger_sequence = p_last_sequence,
        updated_at = NOW() WHERE stream_id = p_stream_id;
END;
$$;
REVOKE EXECUTE ON FUNCTION commit_ledger_batch(TEXT, BIGINT, BIGINT, JSONB) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION commit_ledger_batch(TEXT, BIGINT, BIGINT, JSONB) TO service_role;

-- 102-merchant-analytics.sql
-- Batches nested payment pages in one query. Payment amounts are raw USDC units.
CREATE OR REPLACE FUNCTION graphql_subscription_payments(p_merchant_id UUID, p_requests JSONB)
RETURNS TABLE(request_index INTEGER, payment JSONB) LANGUAGE sql STABLE AS $$
    SELECT (r.ordinality - 1)::INTEGER, to_jsonb(a)
    FROM jsonb_array_elements(p_requests) WITH ORDINALITY r(request, ordinality)
    CROSS JOIN LATERAL (
        SELECT * FROM audit_logs a WHERE a.merchant_id = p_merchant_id
          AND a.action = 'pull.execute' AND a.resource_type = 'subscription'
          AND a.resource_id = r.request->>'id'
        ORDER BY a.created_at DESC, a.id
        LIMIT LEAST(GREATEST((r.request->>'limit')::INTEGER, 1), 100)
        OFFSET LEAST(GREATEST((r.request->>'offset')::INTEGER, 0), 100000)
    ) a;
$$;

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
REVOKE EXECUTE ON FUNCTION graphql_subscription_payments(UUID, JSONB) FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION merchant_analytics(UUID, TIMESTAMPTZ, TIMESTAMPTZ) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION graphql_subscription_payments(UUID, JSONB) TO service_role;
GRANT EXECUTE ON FUNCTION merchant_analytics(UUID, TIMESTAMPTZ, TIMESTAMPTZ) TO service_role;

-- 105-billing-resolution.sql
ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS last_failure JSONB;

-- The audit record and billing-date advancement either both commit or both roll back.
CREATE OR REPLACE FUNCTION waive_subscription_interval(p_subscription_id UUID, p_merchant_id UUID, p_actor_address TEXT)
RETURNS JSONB LANGUAGE plpgsql AS $$
DECLARE v_sub subscriptions; v_interval BIGINT; v_before JSONB;
BEGIN
    SELECT s.* INTO v_sub FROM subscriptions s JOIN plans p ON p.id = s.plan_id
        WHERE s.id = p_subscription_id AND p.merchant_id = p_merchant_id FOR UPDATE OF s;
    IF NOT FOUND OR v_sub.status <> 'past_due' THEN RETURN NULL; END IF;
    IF v_sub.last_failure->>'code' = 'rpc_timeout' AND v_sub.last_failure->>'transaction_hash' IS NOT NULL THEN RETURN NULL; END IF;
    SELECT interval_seconds INTO v_interval FROM plans WHERE id = v_sub.plan_id;
    v_before := to_jsonb(v_sub);
    UPDATE subscriptions SET status = 'active', retry_count = 0,
        dunning_status = NULL, next_dunning_retry_at = NULL, last_failure = NULL,
        next_billing_date = GREATEST(next_billing_date, NOW()) + make_interval(secs => v_interval::DOUBLE PRECISION)
        WHERE id = p_subscription_id RETURNING * INTO v_sub;
    INSERT INTO audit_logs (merchant_id, actor_address, action, resource_type, resource_id, changes_before, changes_after)
        VALUES (p_merchant_id, p_actor_address, 'subscription.interval_waived', 'subscription',
            p_subscription_id::TEXT, v_before, to_jsonb(v_sub));
    RETURN to_jsonb(v_sub);
END;
$$;
REVOKE EXECUTE ON FUNCTION waive_subscription_interval(UUID, UUID, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION waive_subscription_interval(UUID, UUID, TEXT) TO service_role;

-- Reconcile an RPC timeout exactly once, using only the hash previously stored
-- by the backend. The HTTP route verifies its outcome with Soroban RPC first.
CREATE OR REPLACE FUNCTION resolve_pending_pull(p_subscription_id UUID, p_merchant_id UUID,
    p_transaction_hash TEXT, p_succeeded BOOLEAN, p_settled_at TIMESTAMPTZ)
RETURNS JSONB LANGUAGE plpgsql AS $$
DECLARE v_sub subscriptions; v_plan plans; v_before JSONB;
BEGIN
    SELECT s.* INTO v_sub FROM subscriptions s JOIN plans p ON p.id = s.plan_id
        WHERE s.id = p_subscription_id AND p.merchant_id = p_merchant_id FOR UPDATE OF s;
    IF NOT FOUND OR v_sub.last_failure->>'code' IS DISTINCT FROM 'rpc_timeout'
        OR v_sub.last_failure->>'transaction_hash' IS DISTINCT FROM p_transaction_hash THEN RETURN NULL; END IF;
    v_before := to_jsonb(v_sub);
    SELECT * INTO v_plan FROM plans WHERE id = v_sub.plan_id;
    IF p_succeeded THEN
        UPDATE subscriptions SET status = 'active', retry_count = 0, dunning_status = NULL,
            next_dunning_retry_at = NULL, last_failure = NULL,
            next_billing_date = p_settled_at + make_interval(secs => v_plan.interval_seconds::DOUBLE PRECISION)
            WHERE id = p_subscription_id RETURNING * INTO v_sub;
        INSERT INTO audit_logs (merchant_id, actor_address, action, resource_type, resource_id, changes_before, changes_after)
            VALUES (p_merchant_id, NULL, 'pull.execute', 'subscription', p_subscription_id::TEXT,
                v_before, jsonb_build_object('txHash', p_transaction_hash, 'amount', v_plan.usdc_amount::TEXT,
                    'status', v_sub.status, 'next_billing_date', v_sub.next_billing_date));
    ELSE
        UPDATE subscriptions SET last_failure = jsonb_build_object('code', 'unknown',
            'message', 'The previously pending transaction failed on-chain. A fresh retry can now be prepared.',
            'transaction_hash', p_transaction_hash, 'occurred_at', NOW())
            WHERE id = p_subscription_id RETURNING * INTO v_sub;
    END IF;
    RETURN to_jsonb(v_sub);
END;
$$;
REVOKE EXECUTE ON FUNCTION resolve_pending_pull(UUID, UUID, TEXT, BOOLEAN, TIMESTAMPTZ) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION resolve_pending_pull(UUID, UUID, TEXT, BOOLEAN, TIMESTAMPTZ) TO service_role;

-- #143: Custom branded Soroban contract deployment per merchant
ALTER TABLE merchants ADD COLUMN IF NOT EXISTS contract_id VARCHAR(255);

-- #138: GDPR/CCPA Cryptographic Data Shredding & Privacy Compliance
CREATE TABLE IF NOT EXISTS user_encryption_keys (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    merchant_id UUID NOT NULL REFERENCES merchants(id) ON DELETE CASCADE,
    subject_hash VARCHAR(64) NOT NULL,
    encrypted_dek TEXT,
    iv VARCHAR(64),
    auth_tag VARCHAR(64),
    status VARCHAR(32) NOT NULL DEFAULT 'active', -- 'active', 'shredded'
    created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
    shredded_at TIMESTAMP WITH TIME ZONE,
    UNIQUE(merchant_id, subject_hash)
);
CREATE INDEX IF NOT EXISTS user_encryption_keys_merchant_subject_idx ON user_encryption_keys (merchant_id, subject_hash);
ALTER TABLE user_encryption_keys ENABLE ROW LEVEL SECURITY;

CREATE TABLE IF NOT EXISTS compliance_deletion_certificates (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    merchant_id UUID NOT NULL REFERENCES merchants(id) ON DELETE CASCADE,
    subject_hash VARCHAR(64) NOT NULL,
    certificate_data JSONB NOT NULL,
    signature VARCHAR(128) NOT NULL,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS compliance_deletion_certificates_merchant_subject_idx ON compliance_deletion_certificates (merchant_id, subject_hash);
ALTER TABLE compliance_deletion_certificates ENABLE ROW LEVEL SECURITY;
-- 160-payout-splits.sql
-- Automated merchant payout split engine (#160). Each settlement is split
-- between partner treasury wallets; payout_distributions links the primary pull
-- transaction hash to every secondary forward transfer hash.
CREATE TABLE IF NOT EXISTS merchant_payout_splits (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    merchant_id UUID NOT NULL REFERENCES merchants(id) ON DELETE CASCADE,
    recipient_wallet VARCHAR(255) NOT NULL,
    percentage_basis_points INTEGER NOT NULL
        CHECK (percentage_basis_points > 0 AND percentage_basis_points <= 10000),
    label VARCHAR(255),
    is_active BOOLEAN NOT NULL DEFAULT TRUE,
    created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW(),
    UNIQUE (merchant_id, recipient_wallet)
);
CREATE INDEX IF NOT EXISTS merchant_payout_splits_merchant_active_idx
    ON merchant_payout_splits (merchant_id, is_active);

CREATE TABLE IF NOT EXISTS payout_distributions (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    merchant_id UUID NOT NULL REFERENCES merchants(id) ON DELETE CASCADE,
    subscription_id UUID REFERENCES subscriptions(id) ON DELETE SET NULL,
    primary_tx_hash VARCHAR(128) NOT NULL,
    recipient_wallet VARCHAR(255) NOT NULL,
    split_id UUID REFERENCES merchant_payout_splits(id) ON DELETE SET NULL,
    label VARCHAR(255),
    percentage_basis_points INTEGER NOT NULL
        CHECK (percentage_basis_points > 0 AND percentage_basis_points <= 10000),
    amount_usdc_units NUMERIC NOT NULL CHECK (amount_usdc_units >= 0),
    status VARCHAR(32) NOT NULL DEFAULT 'pending'
        CONSTRAINT payout_distributions_status_check
        CHECK (status IN ('pending', 'submitted', 'settled', 'failed', 'skipped')),
    split_tx_hash VARCHAR(128),
    error TEXT,
    -- #495: compare-and-swap retry counter and when the signed hash was stored
    attempts INTEGER NOT NULL DEFAULT 0,
    submitted_at TIMESTAMP WITH TIME ZONE,
    -- #495: correction of amounts stored by the old remainder-to-partner bug
    original_amount_usdc_units NUMERIC,
    overpaid_usdc_units NUMERIC,
    amount_corrected_at TIMESTAMP WITH TIME ZONE,
    settled_at TIMESTAMP WITH TIME ZONE,
    created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW(),
    UNIQUE (primary_tx_hash, recipient_wallet)
);
CREATE INDEX IF NOT EXISTS payout_distributions_merchant_created_idx
    ON payout_distributions (merchant_id, created_at DESC);
CREATE INDEX IF NOT EXISTS payout_distributions_status_idx
    ON payout_distributions (status);
CREATE INDEX IF NOT EXISTS payout_distributions_primary_tx_idx
    ON payout_distributions (primary_tx_hash);
CREATE INDEX IF NOT EXISTS payout_distributions_retry_idx
    ON payout_distributions (status, created_at)
    WHERE status IN ('pending', 'submitted', 'failed');
CREATE OR REPLACE VIEW payout_distribution_overpayments AS
    SELECT id, merchant_id, subscription_id, primary_tx_hash, recipient_wallet,
           percentage_basis_points, amount_usdc_units, overpaid_usdc_units,
           split_tx_hash, status, amount_corrected_at
    FROM payout_distributions
    WHERE overpaid_usdc_units > 0;

ALTER TABLE merchant_payout_splits ENABLE ROW LEVEL SECURITY;
ALTER TABLE payout_distributions ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE merchant_payout_splits FROM PUBLIC, anon, authenticated;
REVOKE ALL ON TABLE payout_distributions FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON merchant_payout_splits TO service_role;
GRANT SELECT, INSERT, UPDATE, DELETE ON payout_distributions TO service_role;
REVOKE ALL ON payout_distribution_overpayments FROM PUBLIC, anon, authenticated;
GRANT SELECT ON payout_distribution_overpayments TO service_role;

-- 164-plan-price-indexation.sql
-- Scheduled plan price indexation (#164): upcoming price changes, advance
-- notices, and one-click subscriber re-authorization tokens.
CREATE TABLE IF NOT EXISTS plan_price_schedules (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    plan_id UUID NOT NULL REFERENCES plans(id) ON DELETE CASCADE,
    merchant_id UUID NOT NULL REFERENCES merchants(id) ON DELETE CASCADE,
    effective_date TIMESTAMP WITH TIME ZONE NOT NULL,
    new_usdc_amount NUMERIC NOT NULL CHECK (new_usdc_amount > 0),
    new_price_amount NUMERIC CHECK (new_price_amount IS NULL OR new_price_amount > 0),
    status VARCHAR(32) NOT NULL DEFAULT 'scheduled'
        CHECK (status IN ('scheduled', 'notified', 'applied', 'cancelled')),
    advance_notice_days INTEGER NOT NULL DEFAULT 30
        CHECK (advance_notice_days >= 0 AND advance_notice_days <= 365),
    notified_at TIMESTAMP WITH TIME ZONE,
    applied_at TIMESTAMP WITH TIME ZONE,
    created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW(),
    UNIQUE (plan_id, effective_date)
);
CREATE INDEX IF NOT EXISTS plan_price_schedules_status_date_idx
    ON plan_price_schedules (status, effective_date);
CREATE INDEX IF NOT EXISTS plan_price_schedules_plan_idx
    ON plan_price_schedules (plan_id, effective_date DESC);

CREATE TABLE IF NOT EXISTS plan_price_reauthorizations (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    schedule_id UUID NOT NULL REFERENCES plan_price_schedules(id) ON DELETE CASCADE,
    subscription_id UUID NOT NULL REFERENCES subscriptions(id) ON DELETE CASCADE,
    token VARCHAR(128) NOT NULL UNIQUE,
    status VARCHAR(32) NOT NULL DEFAULT 'pending'
        CHECK (status IN ('pending', 'authorized', 'expired')),
    expires_at TIMESTAMP WITH TIME ZONE NOT NULL,
    authorized_at TIMESTAMP WITH TIME ZONE,
    created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW(),
    UNIQUE (schedule_id, subscription_id)
);
CREATE INDEX IF NOT EXISTS plan_price_reauthorizations_token_idx
    ON plan_price_reauthorizations (token);
CREATE INDEX IF NOT EXISTS plan_price_reauthorizations_schedule_idx
    ON plan_price_reauthorizations (schedule_id, status);

ALTER TABLE plan_price_schedules ENABLE ROW LEVEL SECURITY;
ALTER TABLE plan_price_reauthorizations ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE plan_price_schedules FROM PUBLIC, anon, authenticated;
REVOKE ALL ON TABLE plan_price_reauthorizations FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON plan_price_schedules TO service_role;
GRANT SELECT, INSERT, UPDATE, DELETE ON plan_price_reauthorizations TO service_role;

-- 185-contract-state-snapshots.sql
-- Automated smart contract state snapshot backup and disaster recovery sync (#185).
CREATE TABLE IF NOT EXISTS contract_state_snapshots (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    snapshot_id VARCHAR(128) NOT NULL UNIQUE,
    contract_id VARCHAR(128) NOT NULL,
    ledger_sequence BIGINT NOT NULL CHECK (ledger_sequence >= 0),
    schema_version VARCHAR(32) NOT NULL DEFAULT '1.0.0',
    checksum_sha256 VARCHAR(64) NOT NULL CHECK (checksum_sha256 ~ '^[0-9a-f]{64}$'),
    vault_count INTEGER NOT NULL DEFAULT 0 CHECK (vault_count >= 0),
    plan_count INTEGER NOT NULL DEFAULT 0 CHECK (plan_count >= 0),
    config_count INTEGER NOT NULL DEFAULT 0 CHECK (config_count >= 0),
    storage_location TEXT,
    encrypted BOOLEAN NOT NULL DEFAULT FALSE,
    snapshot_payload JSONB,
    captured_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW(),
    restored_at TIMESTAMP WITH TIME ZONE,
    created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS contract_state_snapshots_contract_ledger_idx
    ON contract_state_snapshots (contract_id, ledger_sequence DESC);
CREATE INDEX IF NOT EXISTS contract_state_snapshots_captured_at_idx
    ON contract_state_snapshots (captured_at DESC);

ALTER TABLE contract_state_snapshots ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE contract_state_snapshots FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON contract_state_snapshots TO service_role;

-- 11. Webhook Incident Alert Channels (#189)
-- Per-merchant destinations for endpoint incident and recovery alerts.
-- config holds destination-specific settings, including Discord webhook URLs
-- and Telegram chat IDs for automated delivery-failure alerts.
CREATE TABLE IF NOT EXISTS webhook_alert_channels (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    merchant_id UUID NOT NULL REFERENCES merchants(id) ON DELETE CASCADE,
    type VARCHAR(20) NOT NULL CHECK (type IN ('slack', 'pagerduty', 'email', 'discord', 'telegram')),
    config JSONB NOT NULL,
    active BOOLEAN NOT NULL DEFAULT TRUE,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS webhook_alert_channels_merchant_id_idx ON webhook_alert_channels (merchant_id);

-- Cross-asset checkout (#191): router a merchant has approved on-chain for swap subscriptions.
-- The checkout widget reads this to route swap subscriptions through an approved router.
ALTER TABLE plans ADD COLUMN IF NOT EXISTS swap_router_address VARCHAR(56);

-- 12. Dunning Workflows (#190)
-- A merchant's retry cadence and per-step email templates. Without a row the
-- default Day 1 / 3 / 5 / 7 schedule applies.
CREATE TABLE IF NOT EXISTS dunning_workflows (
    merchant_id UUID PRIMARY KEY REFERENCES merchants(id) ON DELETE CASCADE,
    steps JSONB NOT NULL,
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
);
-- Exact metered usage, history-correct retention, and merchant notification templates.
ALTER TABLE merchants ADD COLUMN IF NOT EXISTS notification_email TEXT;
ALTER TABLE plans ADD COLUMN IF NOT EXISTS usage_metric VARCHAR(64);
ALTER TABLE plans ADD COLUMN IF NOT EXISTS usage_limit BIGINT CHECK (usage_limit IS NULL OR usage_limit >= 0);

CREATE TABLE IF NOT EXISTS usage_rollup_windows (window_key TEXT PRIMARY KEY, merchant_id UUID NOT NULL REFERENCES merchants(id) ON DELETE CASCADE, committed_at TIMESTAMPTZ NOT NULL DEFAULT NOW());
CREATE TABLE IF NOT EXISTS usage_rollups (
 merchant_id UUID NOT NULL REFERENCES merchants(id) ON DELETE CASCADE, subscription_id UUID NOT NULL REFERENCES subscriptions(id) ON DELETE CASCADE,
 metric VARCHAR(64) NOT NULL, hour_start TIMESTAMPTZ NOT NULL, quantity BIGINT NOT NULL DEFAULT 0 CHECK(quantity>=0),
 event_count BIGINT NOT NULL DEFAULT 0 CHECK(event_count>=0), updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
 PRIMARY KEY(merchant_id,subscription_id,metric,hour_start));
ALTER TABLE usage_rollup_windows ENABLE ROW LEVEL SECURITY;
ALTER TABLE usage_rollups ENABLE ROW LEVEL SECURITY;
CREATE OR REPLACE FUNCTION commit_usage_window(p_window_key TEXT,p_merchant_id UUID,p_subscription_id UUID,p_metric TEXT,p_window_start TIMESTAMPTZ,p_quantity BIGINT,p_event_count BIGINT)
RETURNS BOOLEAN LANGUAGE plpgsql SECURITY DEFINER AS $$
BEGIN
 INSERT INTO usage_rollup_windows(window_key,merchant_id) VALUES(p_window_key,p_merchant_id) ON CONFLICT DO NOTHING;
 IF NOT FOUND THEN RETURN FALSE; END IF;
 IF NOT EXISTS(SELECT 1 FROM subscriptions s JOIN plans p ON p.id=s.plan_id WHERE s.id=p_subscription_id AND p.merchant_id=p_merchant_id) THEN RAISE EXCEPTION 'subscription does not belong to merchant'; END IF;
 INSERT INTO usage_rollups VALUES(p_merchant_id,p_subscription_id,p_metric,date_trunc('hour',p_window_start),p_quantity,p_event_count,NOW())
 ON CONFLICT(merchant_id,subscription_id,metric,hour_start) DO UPDATE SET quantity=usage_rollups.quantity+EXCLUDED.quantity,event_count=usage_rollups.event_count+EXCLUDED.event_count,updated_at=NOW();
 RETURN TRUE;
END $$;
REVOKE EXECUTE ON FUNCTION commit_usage_window(TEXT,UUID,UUID,TEXT,TIMESTAMPTZ,BIGINT,BIGINT) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION commit_usage_window(TEXT,UUID,UUID,TEXT,TIMESTAMPTZ,BIGINT,BIGINT) TO service_role;

CREATE TABLE IF NOT EXISTS subscription_status_history(id UUID PRIMARY KEY DEFAULT gen_random_uuid(),subscription_id UUID NOT NULL REFERENCES subscriptions(id) ON DELETE CASCADE,status VARCHAR(50) NOT NULL,changed_at TIMESTAMPTZ NOT NULL DEFAULT NOW());
CREATE INDEX IF NOT EXISTS subscription_status_history_lookup_idx ON subscription_status_history(subscription_id,changed_at);
ALTER TABLE subscription_status_history ENABLE ROW LEVEL SECURITY;
INSERT INTO subscription_status_history(subscription_id,status,changed_at) SELECT id,'active',created_at FROM subscriptions s WHERE NOT EXISTS(SELECT 1 FROM subscription_status_history h WHERE h.subscription_id=s.id);
-- Do not invent historical cancellation dates: legacy current state starts now.
INSERT INTO subscription_status_history(subscription_id,status,changed_at) SELECT id,status,NOW() FROM subscriptions s WHERE status<>'active' AND NOT EXISTS(SELECT 1 FROM subscription_status_history h WHERE h.subscription_id=s.id AND h.status=s.status);
CREATE OR REPLACE FUNCTION record_subscription_status() RETURNS TRIGGER LANGUAGE plpgsql AS $$ BEGIN IF TG_OP='INSERT' OR OLD.status IS DISTINCT FROM NEW.status THEN INSERT INTO subscription_status_history(subscription_id,status,changed_at) VALUES(NEW.id,NEW.status,CASE WHEN TG_OP='INSERT' THEN COALESCE(NEW.created_at,NOW()) ELSE NOW() END); END IF; RETURN NEW; END $$;
DROP TRIGGER IF EXISTS subscription_status_history_trigger ON subscriptions;
CREATE TRIGGER subscription_status_history_trigger AFTER INSERT OR UPDATE OF status ON subscriptions FOR EACH ROW EXECUTE FUNCTION record_subscription_status();

CREATE TABLE IF NOT EXISTS notification_templates(merchant_id UUID NOT NULL REFERENCES merchants(id) ON DELETE CASCADE,type VARCHAR(48) NOT NULL CHECK(type IN('payment_receipt','subscription_activated','payment_failed','subscription_cancelled')),subject VARCHAR(200) NOT NULL,markdown TEXT NOT NULL CHECK(length(markdown)<=20000),updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),PRIMARY KEY(merchant_id,type));
ALTER TABLE notification_templates ENABLE ROW LEVEL SECURITY;

-- 13. Stripe fiat billing bridge (#131)
-- Also shipped as migrations/20261018000000_stripe_fiat_billing.sql for existing databases.
-- Stripe Connect account linked to a merchant, used to route Connect events
ALTER TABLE merchants ADD COLUMN IF NOT EXISTS stripe_account_id VARCHAR(255) UNIQUE;

-- Idempotency guard: one row per Stripe event id ever processed
CREATE TABLE IF NOT EXISTS stripe_webhook_events (
    event_id VARCHAR(255) PRIMARY KEY,
    event_type VARCHAR(100) NOT NULL,
    merchant_id UUID REFERENCES merchants(id) ON DELETE SET NULL,
    status VARCHAR(20) NOT NULL CHECK (status IN ('processing', 'processed', 'ignored')),
    outcome VARCHAR(50),
    received_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW(),
    processed_at TIMESTAMP WITH TIME ZONE
);

CREATE TABLE IF NOT EXISTS fiat_subscriptions (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    merchant_id UUID NOT NULL REFERENCES merchants(id) ON DELETE CASCADE,
    stripe_subscription_id VARCHAR(255) NOT NULL UNIQUE,
    stripe_customer_id VARCHAR(255),
    status VARCHAR(50) NOT NULL,
    currency VARCHAR(3) NOT NULL,
    -- Monthly recurring revenue in the currency's minor units (e.g. cents)
    mrr_minor BIGINT NOT NULL DEFAULT 0 CHECK (mrr_minor >= 0),
    current_period_end TIMESTAMP WITH TIME ZONE,
    canceled_at TIMESTAMP WITH TIME ZONE,
    -- Stripe event.created of the newest applied event; older events are skipped
    last_event_created BIGINT NOT NULL DEFAULT 0,
    created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS fiat_subscriptions_merchant_status_idx ON fiat_subscriptions (merchant_id, status);

CREATE TABLE IF NOT EXISTS fiat_payments (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    merchant_id UUID NOT NULL REFERENCES merchants(id) ON DELETE CASCADE,
    stripe_invoice_id VARCHAR(255) NOT NULL UNIQUE,
    stripe_subscription_id VARCHAR(255),
    stripe_customer_id VARCHAR(255),
    amount_minor BIGINT NOT NULL CHECK (amount_minor >= 0),
    currency VARCHAR(3) NOT NULL,
    paid_at TIMESTAMP WITH TIME ZONE NOT NULL,
    created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS fiat_payments_merchant_paid_at_idx ON fiat_payments (merchant_id, paid_at DESC);

ALTER TABLE stripe_webhook_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE fiat_subscriptions ENABLE ROW LEVEL SECURITY;
ALTER TABLE fiat_payments ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE stripe_webhook_events, fiat_subscriptions, fiat_payments FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON stripe_webhook_events, fiat_subscriptions, fiat_payments TO service_role;


-- 14. Subscription verifiable credentials (#132)
-- Also shipped as migrations/20261018000100_subscription_credentials.sql for existing databases.
CREATE TABLE IF NOT EXISTS subscription_credentials (
    jti UUID PRIMARY KEY,
    subscription_id UUID NOT NULL REFERENCES subscriptions(id) ON DELETE CASCADE,
    merchant_id UUID NOT NULL REFERENCES merchants(id) ON DELETE CASCADE,
    -- Pairwise pseudonym of the subscriber wallet; the raw address is never stored here
    subject_hash VARCHAR(64) NOT NULL,
    plan_tier VARCHAR(255) NOT NULL,
    valid_until TIMESTAMP WITH TIME ZONE NOT NULL,
    issued_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS subscription_credentials_subscription_idx ON subscription_credentials (subscription_id);

CREATE TABLE IF NOT EXISTS credential_revocations (
    jti UUID PRIMARY KEY,
    subscription_id UUID,
    reason VARCHAR(200) NOT NULL,
    revoked_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW()
);

ALTER TABLE subscription_credentials ENABLE ROW LEVEL SECURITY;
ALTER TABLE credential_revocations ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE subscription_credentials, credential_revocations FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON subscription_credentials, credential_revocations TO service_role;

-- 15. Escrow disputes & audit log
CREATE TABLE IF NOT EXISTS escrow_disputes (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    contract_id VARCHAR(255) NOT NULL,
    escrow_id VARCHAR(255) NOT NULL,
    merchant_id UUID REFERENCES merchants(id) ON DELETE CASCADE,
    employer_address VARCHAR(255),
    contractor_address VARCHAR(255),
    arbiter_address VARCHAR(255),
    actor_address VARCHAR(255) NOT NULL,
    event_type VARCHAR(50) NOT NULL,
    status VARCHAR(50) NOT NULL,
    disputed_balance NUMERIC NOT NULL DEFAULT 0,
    disputed_balance_units NUMERIC NOT NULL DEFAULT 0,
    ledger_sequence BIGINT NOT NULL,
    transaction_hash VARCHAR(255),
    resolution_url TEXT,
    timeline JSONB NOT NULL DEFAULT '[]'::jsonb,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS escrow_disputes_contract_escrow_idx ON escrow_disputes (contract_id, escrow_id);
CREATE INDEX IF NOT EXISTS escrow_disputes_merchant_id_idx ON escrow_disputes (merchant_id);

ALTER TABLE escrow_disputes ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE escrow_disputes FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON escrow_disputes TO service_role;



-- 16. Merchant analytics challenges
CREATE TABLE IF NOT EXISTS merchant_analytics_challenges (
    id UUID PRIMARY KEY,
    merchant_id UUID NOT NULL REFERENCES merchants(id) ON DELETE CASCADE,
    wallet_address TEXT NOT NULL,
    message TEXT NOT NULL,
    expires_at TIMESTAMPTZ NOT NULL,
    used_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS merchant_analytics_challenges_expiry_idx
    ON merchant_analytics_challenges(expires_at);
ALTER TABLE merchant_analytics_challenges ENABLE ROW LEVEL SECURITY;

-- 17. External billing reconciliation (#506)
-- Audit trail for Stripe and Shopify webhook events reconciled to Orbit
-- subscriptions. merchant_id scopes every row to one merchant so cross-
-- merchant queries are impossible at the database level.
CREATE TABLE IF NOT EXISTS billing_reconciliations (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    subscription_id UUID REFERENCES subscriptions(id) ON DELETE SET NULL,
    merchant_id UUID REFERENCES merchants(id) ON DELETE CASCADE,
    platform VARCHAR(32) NOT NULL CHECK (platform IN ('stripe', 'shopify')),
    event_id VARCHAR(255) NOT NULL,
    event_type VARCHAR(100) NOT NULL,
    external_customer_id VARCHAR(255),
    external_order_id VARCHAR(255),
    status_before VARCHAR(50),
    status_after VARCHAR(50),
    reconciled_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW(),
    payload JSONB NOT NULL DEFAULT '{}'::jsonb,
    metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
    UNIQUE (platform, event_id)
);
CREATE INDEX IF NOT EXISTS billing_reconciliations_merchant_idx
    ON billing_reconciliations (merchant_id, reconciled_at DESC);
CREATE INDEX IF NOT EXISTS billing_reconciliations_subscription_idx
    ON billing_reconciliations (subscription_id);

ALTER TABLE billing_reconciliations ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE billing_reconciliations FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON billing_reconciliations TO service_role;

-- Per-merchant platform integration config (Shopify shop domain, webhook
-- secret, etc.). One row per (merchant, platform) pair.
CREATE TABLE IF NOT EXISTS merchant_integrations (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    merchant_id UUID NOT NULL REFERENCES merchants(id) ON DELETE CASCADE,
    platform VARCHAR(32) NOT NULL CHECK (platform IN ('shopify', 'stripe')),
    shop_domain VARCHAR(255),                -- Shopify: <store>.myshopify.com
    webhook_secret TEXT,                     -- per-merchant HMAC secret
    created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW(),
    UNIQUE (merchant_id, platform)
);
CREATE INDEX IF NOT EXISTS merchant_integrations_platform_domain_idx
    ON merchant_integrations (platform, shop_domain);

ALTER TABLE merchant_integrations ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE merchant_integrations FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON merchant_integrations TO service_role;

-- BEGIN VERSIONED MIGRATION SNAPSHOT
-- Version-ordered UP sections. Catalog parity is checked in test/schema.test.js.

-- snapshot: 20261018000000_stripe_fiat_billing.sql
-- Stripe Connect account linked to a merchant, used to route Connect events
ALTER TABLE merchants ADD COLUMN IF NOT EXISTS stripe_account_id VARCHAR(255) UNIQUE;

-- Idempotency guard: one row per Stripe event id ever processed
CREATE TABLE IF NOT EXISTS stripe_webhook_events (
    event_id VARCHAR(255) PRIMARY KEY,
    event_type VARCHAR(100) NOT NULL,
    merchant_id UUID REFERENCES merchants(id) ON DELETE SET NULL,
    status VARCHAR(20) NOT NULL CHECK (status IN ('processing', 'processed', 'ignored')),
    outcome VARCHAR(50),
    received_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW(),
    processed_at TIMESTAMP WITH TIME ZONE
);

CREATE TABLE IF NOT EXISTS fiat_subscriptions (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    merchant_id UUID NOT NULL REFERENCES merchants(id) ON DELETE CASCADE,
    stripe_subscription_id VARCHAR(255) NOT NULL UNIQUE,
    stripe_customer_id VARCHAR(255),
    status VARCHAR(50) NOT NULL,
    currency VARCHAR(3) NOT NULL,
    -- Monthly recurring revenue in the currency's minor units (e.g. cents)
    mrr_minor BIGINT NOT NULL DEFAULT 0 CHECK (mrr_minor >= 0),
    current_period_end TIMESTAMP WITH TIME ZONE,
    canceled_at TIMESTAMP WITH TIME ZONE,
    -- Stripe event.created of the newest applied event; older events are skipped
    last_event_created BIGINT NOT NULL DEFAULT 0,
    created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS fiat_subscriptions_merchant_status_idx ON fiat_subscriptions (merchant_id, status);

CREATE TABLE IF NOT EXISTS fiat_payments (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    merchant_id UUID NOT NULL REFERENCES merchants(id) ON DELETE CASCADE,
    stripe_invoice_id VARCHAR(255) NOT NULL UNIQUE,
    stripe_subscription_id VARCHAR(255),
    stripe_customer_id VARCHAR(255),
    amount_minor BIGINT NOT NULL CHECK (amount_minor >= 0),
    currency VARCHAR(3) NOT NULL,
    paid_at TIMESTAMP WITH TIME ZONE NOT NULL,
    created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS fiat_payments_merchant_paid_at_idx ON fiat_payments (merchant_id, paid_at DESC);

ALTER TABLE stripe_webhook_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE fiat_subscriptions ENABLE ROW LEVEL SECURITY;
ALTER TABLE fiat_payments ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE stripe_webhook_events, fiat_subscriptions, fiat_payments FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON stripe_webhook_events, fiat_subscriptions, fiat_payments TO service_role;

-- snapshot: 20261018000100_subscription_credentials.sql
CREATE TABLE IF NOT EXISTS subscription_credentials (
    jti UUID PRIMARY KEY,
    subscription_id UUID NOT NULL REFERENCES subscriptions(id) ON DELETE CASCADE,
    merchant_id UUID NOT NULL REFERENCES merchants(id) ON DELETE CASCADE,
    -- Pairwise pseudonym of the subscriber wallet; the raw address is never stored here
    subject_hash VARCHAR(64) NOT NULL,
    plan_tier VARCHAR(255) NOT NULL,
    valid_until TIMESTAMP WITH TIME ZONE NOT NULL,
    issued_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS subscription_credentials_subscription_idx ON subscription_credentials (subscription_id);

CREATE TABLE IF NOT EXISTS credential_revocations (
    jti UUID PRIMARY KEY,
    subscription_id UUID,
    reason VARCHAR(200) NOT NULL,
    revoked_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW()
);

ALTER TABLE subscription_credentials ENABLE ROW LEVEL SECURITY;
ALTER TABLE credential_revocations ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE subscription_credentials, credential_revocations FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON subscription_credentials, credential_revocations TO service_role;

-- snapshot: 20261018000200_payment_links.sql
CREATE TABLE IF NOT EXISTS payment_links (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  merchant_id uuid NOT NULL REFERENCES merchants(id) ON DELETE CASCADE,
  plan_id uuid NOT NULL REFERENCES plans(id) ON DELETE RESTRICT,
  title text NOT NULL CHECK (length(title) BETWEEN 1 AND 140),
  cta_text text NOT NULL DEFAULT 'Pay with USDC',
  accent_color text NOT NULL DEFAULT '#111827' CHECK (accent_color ~ '^#[0-9A-Fa-f]{6}$'),
  redirect_url text,
  collect_email boolean NOT NULL DEFAULT false,
  collect_discord boolean NOT NULL DEFAULT false,
  active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (id, plan_id)
);
CREATE INDEX IF NOT EXISTS payment_links_merchant_created_idx ON payment_links (merchant_id, created_at DESC);
ALTER TABLE payment_links ENABLE ROW LEVEL SECURITY;
-- Merchant access is enforced through authenticated API routes; no direct anonymous table writes.

REVOKE ALL ON payment_links FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON payment_links TO service_role;

-- snapshot: 20261119000000_webhook_dead_letters_and_api_key_tiers.sql
-- Deliveries that still failed after every automatic retry. Kept for merchant
-- inspection and manual replay (POST /webhooks/dead-letters/:id/replay).
CREATE TABLE IF NOT EXISTS webhook_dead_letters (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    delivery_id UUID REFERENCES webhook_deliveries(id) ON DELETE SET NULL,
    webhook_id UUID REFERENCES webhooks(id) ON DELETE CASCADE,
    merchant_id UUID NOT NULL REFERENCES merchants(id) ON DELETE CASCADE,
    event_type VARCHAR(100) NOT NULL,
    payload JSONB NOT NULL,
    destination_url TEXT,
    attempt_count INTEGER NOT NULL,
    last_response_status INTEGER,
    last_response_body TEXT,
    failed_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW(),
    replayed_at TIMESTAMP WITH TIME ZONE,
    replay_status VARCHAR(20) CHECK (replay_status IN ('success', 'failed')),
    created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS webhook_dead_letters_merchant_failed_idx
    ON webhook_dead_letters (merchant_id, failed_at DESC);
-- Backend-only, like webhook_deliveries: RLS with no policies.
ALTER TABLE webhook_dead_letters ENABLE ROW LEVEL SECURITY;

-- Per-key request quota tier used by the API key rate limiter.
ALTER TABLE api_keys ADD COLUMN IF NOT EXISTS rate_limit_tier VARCHAR(16) NOT NULL DEFAULT 'free'
    CHECK (rate_limit_tier IN ('free', 'pro'));

-- snapshot: 20261119223000_recurring_pull_executions.sql
CREATE TABLE IF NOT EXISTS recurring_pull_executions (
    vault_id VARCHAR(64) NOT NULL,
    billing_cycle TIMESTAMP WITH TIME ZONE NOT NULL,
    subscription_id UUID NOT NULL REFERENCES subscriptions(id) ON DELETE CASCADE,
    state VARCHAR(16) NOT NULL CHECK (state IN ('processing', 'retry', 'settled', 'failed')),
    attempt_count INTEGER NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
    next_retry_at TIMESTAMP WITH TIME ZONE,
    lease_token UUID,
    locked_until TIMESTAMP WITH TIME ZONE,
    transaction_hash VARCHAR(64),
    last_error TEXT,
    settled_at TIMESTAMP WITH TIME ZONE,
    created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW(),
    PRIMARY KEY (vault_id, billing_cycle)
);

CREATE INDEX IF NOT EXISTS recurring_pull_executions_due_idx
    ON recurring_pull_executions (state, next_retry_at)
    WHERE state = 'retry';
CREATE INDEX IF NOT EXISTS recurring_pull_executions_subscription_idx
    ON recurring_pull_executions (subscription_id, billing_cycle DESC);

ALTER TABLE recurring_pull_executions ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE recurring_pull_executions FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE recurring_pull_executions TO service_role;

CREATE OR REPLACE FUNCTION claim_recurring_pull_cycle(
    p_vault_id VARCHAR,
    p_billing_cycle TIMESTAMP WITH TIME ZONE,
    p_subscription_id UUID,
    p_lease_token UUID,
    p_lease_seconds INTEGER
)
RETURNS TABLE(claimed BOOLEAN, transaction_hash VARCHAR, attempt_count INTEGER)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_execution recurring_pull_executions%ROWTYPE;
BEGIN
    IF p_lease_seconds <= 0 THEN
        RAISE EXCEPTION 'lease duration must be positive';
    END IF;

    INSERT INTO recurring_pull_executions (
        vault_id, billing_cycle, subscription_id, state, attempt_count,
        lease_token, locked_until
    )
    VALUES (
        p_vault_id, p_billing_cycle, p_subscription_id, 'processing', 1,
        p_lease_token, NOW() + make_interval(secs => p_lease_seconds)
    )
    ON CONFLICT (vault_id, billing_cycle) DO UPDATE
    SET subscription_id = EXCLUDED.subscription_id,
        state = 'processing',
        attempt_count = CASE
            WHEN recurring_pull_executions.transaction_hash IS NULL
                THEN recurring_pull_executions.attempt_count + 1
            ELSE recurring_pull_executions.attempt_count
        END,
        next_retry_at = NULL,
        lease_token = EXCLUDED.lease_token,
        locked_until = EXCLUDED.locked_until,
        updated_at = NOW()
    WHERE (
        recurring_pull_executions.state = 'retry'
        AND recurring_pull_executions.next_retry_at <= NOW()
    ) OR (
        recurring_pull_executions.state = 'processing'
        AND recurring_pull_executions.locked_until <= NOW()
    )
    RETURNING * INTO v_execution;

    IF FOUND THEN
        RETURN QUERY SELECT TRUE, v_execution.transaction_hash, v_execution.attempt_count;
    ELSE
        RETURN QUERY SELECT FALSE, NULL::VARCHAR, 0;
    END IF;
END;
$$;

REVOKE ALL ON FUNCTION claim_recurring_pull_cycle(VARCHAR, TIMESTAMP WITH TIME ZONE, UUID, UUID, INTEGER)
    FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION claim_recurring_pull_cycle(VARCHAR, TIMESTAMP WITH TIME ZONE, UUID, UUID, INTEGER)
    TO service_role;

CREATE OR REPLACE FUNCTION settle_recurring_pull_cycle(
    p_vault_id VARCHAR,
    p_billing_cycle TIMESTAMP WITH TIME ZONE,
    p_lease_token UUID,
    p_transaction_hash VARCHAR,
    p_settled_at TIMESTAMP WITH TIME ZONE,
    p_next_billing_date TIMESTAMP WITH TIME ZONE
)
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_subscription_id UUID;
BEGIN
    SELECT subscription_id INTO v_subscription_id
    FROM recurring_pull_executions
    WHERE vault_id = p_vault_id
      AND billing_cycle = p_billing_cycle
      AND lease_token = p_lease_token
      AND state = 'processing'
    FOR UPDATE;

    IF NOT FOUND THEN
        RETURN FALSE;
    END IF;

    UPDATE subscriptions
    SET next_billing_date = p_next_billing_date,
        status = 'active',
        retry_count = 0,
        dunning_status = NULL,
        next_dunning_retry_at = NULL,
        last_failure = NULL
    WHERE id = v_subscription_id;

    UPDATE recurring_pull_executions
    SET state = 'settled',
        transaction_hash = p_transaction_hash,
        settled_at = p_settled_at,
        next_retry_at = NULL,
        last_error = NULL,
        lease_token = NULL,
        locked_until = NULL,
        updated_at = p_settled_at
    WHERE vault_id = p_vault_id
      AND billing_cycle = p_billing_cycle
      AND lease_token = p_lease_token
      AND state = 'processing';

    RETURN FOUND;
END;
$$;

REVOKE ALL ON FUNCTION settle_recurring_pull_cycle(VARCHAR, TIMESTAMP WITH TIME ZONE, UUID, VARCHAR, TIMESTAMP WITH TIME ZONE, TIMESTAMP WITH TIME ZONE)
    FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION settle_recurring_pull_cycle(VARCHAR, TIMESTAMP WITH TIME ZONE, UUID, VARCHAR, TIMESTAMP WITH TIME ZONE, TIMESTAMP WITH TIME ZONE)
    TO service_role;

-- snapshot: 20261121000000_escrow_disputes.sql
CREATE TABLE IF NOT EXISTS escrow_disputes (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    contract_id VARCHAR(255) NOT NULL,
    escrow_id VARCHAR(255) NOT NULL,
    merchant_id UUID REFERENCES merchants(id) ON DELETE CASCADE,
    employer_address VARCHAR(255),
    contractor_address VARCHAR(255),
    arbiter_address VARCHAR(255),
    actor_address VARCHAR(255) NOT NULL,
    event_type VARCHAR(50) NOT NULL,
    status VARCHAR(50) NOT NULL,
    disputed_balance NUMERIC NOT NULL DEFAULT 0,
    disputed_balance_units NUMERIC NOT NULL DEFAULT 0,
    ledger_sequence BIGINT NOT NULL,
    transaction_hash VARCHAR(255),
    resolution_url TEXT,
    timeline JSONB NOT NULL DEFAULT '[]'::jsonb,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS escrow_disputes_contract_escrow_idx ON escrow_disputes (contract_id, escrow_id);
CREATE INDEX IF NOT EXISTS escrow_disputes_merchant_id_idx ON escrow_disputes (merchant_id);

ALTER TABLE escrow_disputes ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE escrow_disputes FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON escrow_disputes TO service_role;

-- snapshot: 20261121000100_billing_reconciliations.sql
CREATE TABLE IF NOT EXISTS billing_reconciliations (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    subscription_id UUID REFERENCES subscriptions(id) ON DELETE SET NULL,
    merchant_id UUID REFERENCES merchants(id) ON DELETE CASCADE,
    platform VARCHAR(32) NOT NULL CHECK (platform IN ('stripe', 'shopify')),
    event_id VARCHAR(255) NOT NULL,
    event_type VARCHAR(100) NOT NULL,
    external_customer_id VARCHAR(255),
    external_order_id VARCHAR(255),
    status_before VARCHAR(50),
    status_after VARCHAR(50),
    reconciled_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW(),
    payload JSONB NOT NULL DEFAULT '{}'::jsonb,
    metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
    UNIQUE (platform, event_id)
);

CREATE INDEX IF NOT EXISTS billing_reconciliations_subscription_idx ON billing_reconciliations(subscription_id);
CREATE INDEX IF NOT EXISTS billing_reconciliations_platform_idx ON billing_reconciliations(platform, event_id);

ALTER TABLE billing_reconciliations ADD COLUMN IF NOT EXISTS customer_email VARCHAR(255);
CREATE INDEX IF NOT EXISTS billing_reconciliations_merchant_idx
    ON billing_reconciliations (merchant_id, reconciled_at DESC);
ALTER TABLE billing_reconciliations ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE billing_reconciliations FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON billing_reconciliations TO service_role;

-- snapshot: 20261121000200_exchange_rate_history.sql
CREATE TABLE IF NOT EXISTS exchange_rate_history (
    id BIGSERIAL PRIMARY KEY,
    asset VARCHAR(8) NOT NULL,
    price_usd DOUBLE PRECISION NOT NULL CHECK (price_usd > 0),
    source VARCHAR(64) NOT NULL,
    captured_at TIMESTAMP WITH TIME ZONE NOT NULL,
    archive_hour TIMESTAMP WITH TIME ZONE NOT NULL,
    created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW(),
    UNIQUE (asset, archive_hour)
);

CREATE INDEX IF NOT EXISTS exchange_rate_history_asset_hour_idx
    ON exchange_rate_history (asset, archive_hour DESC);

ALTER TABLE exchange_rate_history ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE exchange_rate_history FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT ON TABLE exchange_rate_history TO service_role;

-- snapshot: 20261122000000_telegram_discord_webhook_alerts.sql
ALTER TABLE webhook_alert_channels
    DROP CONSTRAINT IF EXISTS webhook_alert_channels_type_check;
ALTER TABLE webhook_alert_channels
    ADD CONSTRAINT webhook_alert_channels_type_check
    CHECK (type IN ('slack', 'pagerduty', 'email', 'discord', 'telegram'));

-- snapshot: 20261122120000_merchant_brand_profile.sql
ALTER TABLE merchants
    ADD COLUMN IF NOT EXISTS tagline VARCHAR(160),
    ADD COLUMN IF NOT EXISTS support_email VARCHAR(254),
    ADD COLUMN IF NOT EXISTS website_url TEXT,
    ADD COLUMN IF NOT EXISTS logo_url TEXT,
    ADD COLUMN IF NOT EXISTS banner_url TEXT,
    ADD COLUMN IF NOT EXISTS accent_color VARCHAR(7)
        CHECK (accent_color IS NULL OR accent_color ~ '^#[0-9a-fA-F]{6}$');

-- snapshot: 20261213000000_payment_link_branding.sql
ALTER TABLE payment_links
    ADD COLUMN IF NOT EXISTS headline VARCHAR(160),
    ADD COLUMN IF NOT EXISTS logo_url TEXT,
    ADD COLUMN IF NOT EXISTS terms_url TEXT;

-- snapshot: 20261217000000_churn_survey_responses.sql
CREATE TABLE IF NOT EXISTS churn_survey_responses (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    merchant_id UUID NOT NULL REFERENCES merchants(id) ON DELETE CASCADE,
    subscriber_wallet VARCHAR(255) NOT NULL,
    plan_id UUID REFERENCES plans(id) ON DELETE SET NULL,
    reason VARCHAR(255) NOT NULL,
    comment TEXT,
    retention_accepted BOOLEAN NOT NULL DEFAULT FALSE,
    created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_churn_survey_responses_merchant_created
    ON churn_survey_responses (merchant_id, created_at DESC);

-- snapshot: 20261217000100_payroll_contacts.sql
CREATE TABLE IF NOT EXISTS payroll_contacts (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    merchant_id UUID NOT NULL REFERENCES merchants(id) ON DELETE CASCADE,
    name VARCHAR(255) NOT NULL,
    role VARCHAR(255) NOT NULL DEFAULT '',
    wallet_address VARCHAR(255) NOT NULL,
    amount NUMERIC NOT NULL CHECK (amount > 0),
    created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW(),
    UNIQUE (merchant_id, wallet_address)
);

CREATE INDEX IF NOT EXISTS idx_payroll_contacts_merchant
    ON payroll_contacts (merchant_id, created_at DESC);

-- snapshot: 20261217000200_merchant_analytics_challenges.sql
CREATE TABLE IF NOT EXISTS merchant_analytics_challenges (
    id UUID PRIMARY KEY,
    merchant_id UUID NOT NULL REFERENCES merchants(id) ON DELETE CASCADE,
    wallet_address TEXT NOT NULL,
    message TEXT NOT NULL,
    expires_at TIMESTAMPTZ NOT NULL,
    used_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS merchant_analytics_challenges_expiry_idx
    ON merchant_analytics_challenges(expires_at);
ALTER TABLE merchant_analytics_challenges ENABLE ROW LEVEL SECURITY;
-- No anon/authenticated policies. Access only with backend service_role.

CREATE OR REPLACE FUNCTION merchant_analytics_overview(
    p_merchant_id UUID, p_start TIMESTAMPTZ, p_end TIMESTAMPTZ
) RETURNS JSONB
LANGUAGE sql STABLE SECURITY INVOKER SET search_path = public AS $$
  WITH merchant_subs AS (
    SELECT s.status, s.created_at, p.currency, p.usdc_amount, p.interval_seconds
      FROM subscriptions s
      JOIN plans p ON p.id = s.plan_id
     WHERE p.merchant_id = p_merchant_id
  ),
  subscriber_totals AS (
    SELECT
      count(*) FILTER (WHERE status = 'active')::integer AS active_count,
      count(*) FILTER (WHERE created_at >= p_start AND created_at < p_end)::integer AS new_count,
      count(*) FILTER (WHERE created_at >= p_start - (p_end - p_start) AND created_at < p_start)::integer AS previous_count,
      COALESCE(sum(CASE
          WHEN status = 'active' AND (currency IS NULL OR currency = 'USDC')
            AND interval_seconds > 0 AND usdc_amount >= 0
          THEN usdc_amount::numeric * 2629800 / interval_seconds
          ELSE 0::numeric END), 0::numeric) AS mrr_units,
      count(*) FILTER (WHERE status = 'active' AND
          (currency IS DISTINCT FROM 'USDC' AND currency IS NOT NULL
           OR usdc_amount IS NULL OR interval_seconds IS NULL OR interval_seconds <= 0))::integer AS excluded_count
    FROM merchant_subs
  ),
  settled AS (
    SELECT settled_at, amount_usdc_units::numeric AS amount
      FROM payment_transactions
     WHERE merchant_id = p_merchant_id AND status = 'settled'
  ),
  revenue_totals AS (
    SELECT COALESCE(sum(amount), 0::numeric) AS all_time,
           COALESCE(sum(amount) FILTER (WHERE settled_at >= p_start AND settled_at < p_end), 0::numeric) AS in_range
    FROM settled
  ),
  grouped AS (
    SELECT (settled_at AT TIME ZONE 'UTC')::date AS day,
           sum(amount) AS units
      FROM settled
     WHERE settled_at >= p_start AND settled_at < p_end
     GROUP BY (settled_at AT TIME ZONE 'UTC')::date
  )
  SELECT jsonb_build_object(
      'active_subscribers', st.active_count,
      'new_subscribers', st.new_count,
      'previous_new_subscribers', st.previous_count,
      'mrr_usdc_units', round(st.mrr_units)::text,
      'mrr_incomplete', (st.excluded_count > 0),
      'settled_volume_usdc_units', rt.all_time::text,
      'period_settled_usdc_units', rt.in_range::text,
      'points', COALESCE((SELECT jsonb_agg(jsonb_build_object(
          'date', g.day::text, 'amount_usdc_units', g.units::text) ORDER BY g.day) FROM grouped g), '[]'::jsonb)
  )
  FROM subscriber_totals st CROSS JOIN revenue_totals rt;
$$;
REVOKE ALL ON FUNCTION merchant_analytics_overview(UUID, TIMESTAMPTZ, TIMESTAMPTZ) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION merchant_analytics_overview(UUID, TIMESTAMPTZ, TIMESTAMPTZ) TO service_role;

-- snapshot: 20261217000201_merchant_domains.sql
CREATE TABLE IF NOT EXISTS merchant_domains (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    merchant_id UUID NOT NULL REFERENCES merchants(id) ON DELETE CASCADE,
    domain VARCHAR(253) NOT NULL,
    verification_status VARCHAR(32) NOT NULL DEFAULT 'pending_dns',
    verification_token VARCHAR(64) NOT NULL,
    cname_target VARCHAR(253) NOT NULL DEFAULT 'cname.orbit.app',
    vanity_slugs JSONB NOT NULL DEFAULT '[]'::jsonb,
    created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW(),
    UNIQUE (merchant_id, domain)
);

CREATE INDEX IF NOT EXISTS idx_merchant_domains_merchant
    ON merchant_domains (merchant_id, created_at DESC);

-- snapshot: 20261217000300_gift_passes_and_tax_compliance.sql
CREATE TABLE IF NOT EXISTS gift_passes (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    merchant_id UUID NOT NULL REFERENCES merchants(id) ON DELETE CASCADE,
    code VARCHAR(64) NOT NULL,
    plan_id VARCHAR(128) NOT NULL,
    plan_name VARCHAR(255) NOT NULL,
    months INTEGER NOT NULL CHECK (months > 0),
    amount NUMERIC NOT NULL CHECK (amount >= 0),
    claim_url TEXT NOT NULL,
    state VARCHAR(32) NOT NULL DEFAULT 'unclaimed',
    claimed_at TIMESTAMP WITH TIME ZONE,
    claimed_by VARCHAR(255),
    created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW(),
    UNIQUE (merchant_id, code)
);

CREATE INDEX IF NOT EXISTS idx_gift_passes_merchant
    ON gift_passes (merchant_id, created_at DESC);

CREATE TABLE IF NOT EXISTS merchant_tax_profiles (
    merchant_id UUID PRIMARY KEY REFERENCES merchants(id) ON DELETE CASCADE,
    business_legal_name VARCHAR(255) NOT NULL,
    registered_entity_address TEXT NOT NULL,
    city VARCHAR(128),
    state_province VARCHAR(128),
    postal_code VARCHAR(32),
    country VARCHAR(8) NOT NULL,
    tax_id VARCHAR(128) NOT NULL,
    vat_number VARCHAR(128),
    updated_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS contractor_tax_records (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    merchant_id UUID NOT NULL REFERENCES merchants(id) ON DELETE CASCADE,
    wallet_address VARCHAR(128) NOT NULL,
    legal_name VARCHAR(255) NOT NULL,
    country VARCHAR(8) NOT NULL,
    tax_id VARCHAR(128) NOT NULL DEFAULT '',
    tax_form VARCHAR(16) NOT NULL DEFAULT 'pending',
    withholding_exempt BOOLEAN NOT NULL DEFAULT FALSE,
    submitted_at TIMESTAMP WITH TIME ZONE,
    notes TEXT,
    updated_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW(),
    UNIQUE (merchant_id, wallet_address)
);

CREATE INDEX IF NOT EXISTS idx_contractor_tax_records_merchant
    ON contractor_tax_records (merchant_id, updated_at DESC);

-- snapshot: 20261217000301_gift_passes_payment_and_claims.sql
CREATE TABLE IF NOT EXISTS gift_pass_batches (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    merchant_id UUID NOT NULL REFERENCES merchants(id) ON DELETE CASCADE,
    plan_id UUID REFERENCES plans(id) ON DELETE SET NULL,
    quantity INT NOT NULL,
    months INT NOT NULL,
    unit_price DECIMAL(18, 8) NOT NULL,
    total_amount DECIMAL(18, 8) NOT NULL,
    payment_tx_hash VARCHAR(255),
    payment_status VARCHAR(50) NOT NULL DEFAULT 'pending',
    created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW(),
    paid_at TIMESTAMP WITH TIME ZONE,
    created_by_wallet VARCHAR(255) NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_gift_pass_batches_merchant
    ON gift_pass_batches (merchant_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_gift_pass_batches_payment_status
    ON gift_pass_batches (payment_status, created_at DESC);

CREATE TABLE IF NOT EXISTS gift_pass_codes (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    batch_id UUID NOT NULL REFERENCES gift_pass_batches(id) ON DELETE CASCADE,
    code_hash VARCHAR(255) NOT NULL UNIQUE,
    claim_url VARCHAR(2048) NOT NULL,
    merchant_id UUID NOT NULL REFERENCES merchants(id) ON DELETE CASCADE,
    plan_id UUID REFERENCES plans(id) ON DELETE SET NULL,
    months INT NOT NULL,
    amount DECIMAL(18, 8) NOT NULL,
    state VARCHAR(50) NOT NULL DEFAULT 'unclaimed',
    claim_attempts INT NOT NULL DEFAULT 0,
    last_attempt_at TIMESTAMP WITH TIME ZONE,
    claimed_by_wallet VARCHAR(255),
    claimed_at TIMESTAMP WITH TIME ZONE,
    expires_at TIMESTAMP WITH TIME ZONE NOT NULL,
    created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_gift_pass_codes_merchant
    ON gift_pass_codes (merchant_id, state, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_gift_pass_codes_batch
    ON gift_pass_codes (batch_id, state);

CREATE INDEX IF NOT EXISTS idx_gift_pass_codes_expires
    ON gift_pass_codes (expires_at);

CREATE TABLE IF NOT EXISTS gift_pass_claim_rate_limits (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    code_prefix VARCHAR(10) NOT NULL,
    ip_address VARCHAR(45) NOT NULL,
    attempt_count INT NOT NULL DEFAULT 1,
    first_attempt_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW(),
    UNIQUE(code_prefix, ip_address)
);

CREATE INDEX IF NOT EXISTS idx_gift_pass_rate_limits_expiry
    ON gift_pass_claim_rate_limits (first_attempt_at);

-- snapshot: 20261217000302_wallet_auth_and_multisig.sql
CREATE TABLE IF NOT EXISTS wallet_auth_challenges (
    nonce TEXT PRIMARY KEY,
    address VARCHAR(56) NOT NULL,
    message TEXT NOT NULL,
    expires_at TIMESTAMPTZ NOT NULL,
    used_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS wallet_auth_challenges_expiry_idx ON wallet_auth_challenges (expires_at);
ALTER TABLE wallet_auth_challenges ENABLE ROW LEVEL SECURITY;

CREATE TABLE IF NOT EXISTS merchant_sessions (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    merchant_id UUID NOT NULL REFERENCES merchants(id) ON DELETE CASCADE,
    token_hash CHAR(64) NOT NULL UNIQUE,
    expires_at TIMESTAMPTZ NOT NULL,
    revoked_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS merchant_sessions_merchant_idx ON merchant_sessions (merchant_id, expires_at);
ALTER TABLE merchant_sessions ENABLE ROW LEVEL SECURITY;

CREATE TABLE IF NOT EXISTS multisig_proposals (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    merchant_id UUID NOT NULL REFERENCES merchants(id) ON DELETE CASCADE,
    title VARCHAR(255) NOT NULL,
    unsigned_envelope_xdr TEXT NOT NULL,
    signed_envelope_xdr TEXT,
    signers JSONB NOT NULL,
    threshold INTEGER NOT NULL CHECK (threshold > 0),
    collected_weight INTEGER NOT NULL DEFAULT 0 CHECK (collected_weight >= 0),
    status VARCHAR(32) NOT NULL DEFAULT 'collecting'
        CHECK (status IN ('collecting', 'ready', 'pending', 'broadcast', 'failed')),
    tx_hash VARCHAR(128),
    result JSONB,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS multisig_proposals_merchant_idx ON multisig_proposals (merchant_id, created_at DESC);
ALTER TABLE multisig_proposals ENABLE ROW LEVEL SECURITY;

CREATE TABLE IF NOT EXISTS multisig_proposal_signatures (
    proposal_id UUID NOT NULL REFERENCES multisig_proposals(id) ON DELETE CASCADE,
    wallet_address VARCHAR(56) NOT NULL,
    signature TEXT NOT NULL,
    hint VARCHAR(8) NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (proposal_id, wallet_address)
);
ALTER TABLE multisig_proposal_signatures ENABLE ROW LEVEL SECURITY;

CREATE TABLE IF NOT EXISTS payroll_batches (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    merchant_id UUID NOT NULL REFERENCES merchants(id) ON DELETE CASCADE,
    contract_id VARCHAR(56) NOT NULL,
    token_id VARCHAR(56) NOT NULL,
    recipients JSONB NOT NULL,
    total_amount NUMERIC NOT NULL CHECK (total_amount > 0),
    status VARCHAR(32) NOT NULL CHECK (status IN ('pending', 'confirmed', 'failed')),
    tx_hash VARCHAR(128),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    confirmed_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS payroll_batches_merchant_idx ON payroll_batches (merchant_id, created_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS payroll_batches_merchant_tx_hash_idx ON payroll_batches (merchant_id, tx_hash) WHERE tx_hash IS NOT NULL;
ALTER TABLE payroll_batches ENABLE ROW LEVEL SECURITY;

-- snapshot: 20261217000400_merchant_notifications_inbox.sql
CREATE TABLE IF NOT EXISTS merchant_notifications (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    merchant_id UUID NOT NULL REFERENCES merchants(id) ON DELETE CASCADE,
    org_member_id UUID REFERENCES organization_members(id) ON DELETE SET NULL,
    event_type VARCHAR(100) NOT NULL,
    title VARCHAR(255) NOT NULL,
    message TEXT NOT NULL,
    metadata JSONB,
    is_read BOOLEAN NOT NULL DEFAULT FALSE,
    read_at TIMESTAMP WITH TIME ZONE,
    created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_merchant_notifications_merchant_created
    ON merchant_notifications (merchant_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_merchant_notifications_unread
    ON merchant_notifications (merchant_id, is_read, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_merchant_notifications_type
    ON merchant_notifications (merchant_id, event_type, created_at DESC);

CREATE TABLE IF NOT EXISTS merchant_notification_preferences (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    merchant_id UUID NOT NULL UNIQUE REFERENCES merchants(id) ON DELETE CASCADE,
    event_types JSONB NOT NULL DEFAULT '[]'::jsonb,
    created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW()
);

-- snapshot: 20261220000000_customer_payment_retry.sql
ALTER TABLE recurring_pull_executions
    ADD COLUMN IF NOT EXISTS customer_retry_requested_at TIMESTAMP WITH TIME ZONE;

CREATE OR REPLACE FUNCTION rearm_recurring_pull_cycle(
    p_vault_id VARCHAR,
    p_billing_cycle TIMESTAMP WITH TIME ZONE,
    p_subscription_id UUID,
    p_expected_transaction_hash VARCHAR,
    p_clear_transaction_hash BOOLEAN,
    p_min_interval_seconds INTEGER
)
RETURNS TABLE(outcome VARCHAR, retry_after_seconds INTEGER)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_execution recurring_pull_executions%ROWTYPE;
BEGIN
    IF p_min_interval_seconds < 0 THEN
        RAISE EXCEPTION 'retry interval must not be negative';
    END IF;

    SELECT * INTO v_execution
    FROM recurring_pull_executions
    WHERE vault_id = p_vault_id AND billing_cycle = p_billing_cycle
    FOR UPDATE;

    IF NOT FOUND THEN
        -- The cycle was never attempted by the worker (for example a manual
        -- pull failed): start it as a due retry and remember the request time.
        INSERT INTO recurring_pull_executions (
            vault_id, billing_cycle, subscription_id, state, attempt_count,
            next_retry_at, customer_retry_requested_at
        )
        VALUES (p_vault_id, p_billing_cycle, p_subscription_id, 'retry', 0, NOW(), NOW())
        ON CONFLICT (vault_id, billing_cycle) DO NOTHING;
        IF FOUND THEN
            RETURN QUERY SELECT 'rearmed'::VARCHAR, 0;
        ELSE
            RETURN QUERY SELECT 'conflict'::VARCHAR, 0;
        END IF;
        RETURN;
    END IF;

    IF v_execution.state <> 'failed'
        OR v_execution.transaction_hash IS DISTINCT FROM p_expected_transaction_hash THEN
        RETURN QUERY SELECT 'conflict'::VARCHAR, 0;
        RETURN;
    END IF;

    IF v_execution.customer_retry_requested_at IS NOT NULL
        AND v_execution.customer_retry_requested_at + make_interval(secs => p_min_interval_seconds) > NOW() THEN
        RETURN QUERY SELECT 'rate_limited'::VARCHAR,
            CEIL(EXTRACT(EPOCH FROM (v_execution.customer_retry_requested_at
                + make_interval(secs => p_min_interval_seconds) - NOW())))::INTEGER;
        RETURN;
    END IF;

    UPDATE recurring_pull_executions
    SET state = 'retry',
        attempt_count = 0,
        next_retry_at = NOW(),
        transaction_hash = CASE WHEN p_clear_transaction_hash THEN NULL ELSE transaction_hash END,
        last_error = NULL,
        lease_token = NULL,
        locked_until = NULL,
        customer_retry_requested_at = NOW(),
        updated_at = NOW()
    WHERE vault_id = p_vault_id AND billing_cycle = p_billing_cycle;

    RETURN QUERY SELECT 'rearmed'::VARCHAR, 0;
END;
$$;

REVOKE ALL ON FUNCTION rearm_recurring_pull_cycle(VARCHAR, TIMESTAMP WITH TIME ZONE, UUID, VARCHAR, BOOLEAN, INTEGER)
    FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION rearm_recurring_pull_cycle(VARCHAR, TIMESTAMP WITH TIME ZONE, UUID, VARCHAR, BOOLEAN, INTEGER)
    TO service_role;

-- snapshot: 20261220000001_subscription_resubscribe.sql
ALTER TABLE subscriptions
    DROP CONSTRAINT IF EXISTS subscriptions_plan_id_customer_wallet_address_key;
CREATE UNIQUE INDEX IF NOT EXISTS subscriptions_open_plan_wallet_idx
    ON subscriptions (plan_id, customer_wallet_address)
    WHERE status <> 'cancelled';
-- History lookups for one wallet and plan, newest first.
CREATE INDEX IF NOT EXISTS subscriptions_plan_wallet_created_idx
    ON subscriptions (plan_id, customer_wallet_address, created_at DESC);

-- snapshot: 20261220000100_merchant_cancellation_onchain.sql
ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS cancellation_requested_at TIMESTAMP WITH TIME ZONE;
ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS cancellation_previous_status VARCHAR(50);
ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS cancellation_reason TEXT;
ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS cancellation_tx_hash VARCHAR(128);
ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS cancelled_at TIMESTAMP WITH TIME ZONE;
CREATE INDEX IF NOT EXISTS subscriptions_cancelling_idx
    ON subscriptions (cancellation_requested_at)
    WHERE status = 'cancelling';

-- snapshot: 20261220000200_price_change_consent.sql
ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS agreed_usdc_amount NUMERIC
    CHECK (agreed_usdc_amount IS NULL OR agreed_usdc_amount > 0);
-- Existing USDC subscriptions: the price they subscribed at. Where a plan price was
-- already raised without consent, the vault still holds the old amount and the
-- reconciler corrects agreed_usdc_amount from get_vault on its next run.
UPDATE subscriptions s
   SET agreed_usdc_amount = CASE
           WHEN s.coupon_id IS NOT NULL AND s.promotion_currency = 'USDC' AND s.promotion_discounted_amount > 0
           THEN s.promotion_discounted_amount
           ELSE p.usdc_amount END
  FROM plans p
 WHERE p.id = s.plan_id
   AND s.agreed_usdc_amount IS NULL
   AND (p.currency IS NULL OR p.currency = 'USDC')
   AND p.usdc_amount > 0;

-- What happens to a customer who does not answer: keep paying the old price, or end the subscription
ALTER TABLE plan_price_schedules ADD COLUMN IF NOT EXISTS non_response_action VARCHAR(16) NOT NULL DEFAULT 'keep_old_price'
    CHECK (non_response_action IN ('keep_old_price', 'cancel'));

ALTER TABLE plan_price_reauthorizations ADD COLUMN IF NOT EXISTS transaction_hash VARCHAR(128);
ALTER TABLE plan_price_reauthorizations ADD COLUMN IF NOT EXISTS customer_notified_at TIMESTAMP WITH TIME ZONE;
-- Set when a pending request expires: 'kept_old_price' or 'cancelled'
ALTER TABLE plan_price_reauthorizations ADD COLUMN IF NOT EXISTS resolution VARCHAR(32)
    CHECK (resolution IS NULL OR resolution IN ('kept_old_price', 'cancelled'));

-- MRR from the amounts customers actually pay, not the plan's current price
CREATE OR REPLACE FUNCTION merchant_analytics_overview(
    p_merchant_id UUID, p_start TIMESTAMPTZ, p_end TIMESTAMPTZ
) RETURNS JSONB
LANGUAGE sql STABLE SECURITY INVOKER SET search_path = public AS $$
  WITH merchant_subs AS (
    SELECT s.status, s.created_at, p.currency,
           COALESCE(s.agreed_usdc_amount, p.usdc_amount) AS usdc_amount, p.interval_seconds
      FROM subscriptions s
      JOIN plans p ON p.id = s.plan_id
     WHERE p.merchant_id = p_merchant_id
  ),
  subscriber_totals AS (
    SELECT
      count(*) FILTER (WHERE status = 'active')::integer AS active_count,
      count(*) FILTER (WHERE created_at >= p_start AND created_at < p_end)::integer AS new_count,
      count(*) FILTER (WHERE created_at >= p_start - (p_end - p_start) AND created_at < p_start)::integer AS previous_count,
      COALESCE(sum(CASE
          WHEN status = 'active' AND (currency IS NULL OR currency = 'USDC')
            AND interval_seconds > 0 AND usdc_amount >= 0
          THEN usdc_amount::numeric * 2629800 / interval_seconds
          ELSE 0::numeric END), 0::numeric) AS mrr_units,
      count(*) FILTER (WHERE status = 'active' AND
          (currency IS DISTINCT FROM 'USDC' AND currency IS NOT NULL
           OR usdc_amount IS NULL OR interval_seconds IS NULL OR interval_seconds <= 0))::integer AS excluded_count
    FROM merchant_subs
  ),
  settled AS (
    SELECT settled_at, amount_usdc_units::numeric AS amount
      FROM payment_transactions
     WHERE merchant_id = p_merchant_id AND status = 'settled'
  ),
  revenue_totals AS (
    SELECT COALESCE(sum(amount), 0::numeric) AS all_time,
           COALESCE(sum(amount) FILTER (WHERE settled_at >= p_start AND settled_at < p_end), 0::numeric) AS in_range
    FROM settled
  ),
  grouped AS (
    SELECT (settled_at AT TIME ZONE 'UTC')::date AS day,
           sum(amount) AS units
      FROM settled
     WHERE settled_at >= p_start AND settled_at < p_end
     GROUP BY (settled_at AT TIME ZONE 'UTC')::date
  )
  SELECT jsonb_build_object(
      'active_subscribers', st.active_count,
      'new_subscribers', st.new_count,
      'previous_new_subscribers', st.previous_count,
      'mrr_usdc_units', round(st.mrr_units)::text,
      'mrr_incomplete', (st.excluded_count > 0),
      'settled_volume_usdc_units', rt.all_time::text,
      'period_settled_usdc_units', rt.in_range::text,
      'points', COALESCE((SELECT jsonb_agg(jsonb_build_object(
          'date', g.day::text, 'amount_usdc_units', g.units::text) ORDER BY g.day) FROM grouped g), '[]'::jsonb)
  )
  FROM subscriber_totals st CROSS JOIN revenue_totals rt;
$$;
REVOKE ALL ON FUNCTION merchant_analytics_overview(UUID, TIMESTAMPTZ, TIMESTAMPTZ) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION merchant_analytics_overview(UUID, TIMESTAMPTZ, TIMESTAMPTZ) TO service_role;

-- snapshot: 20261220000300_api_key_organization_scope.sql
ALTER TABLE api_keys ADD COLUMN IF NOT EXISTS organization_id UUID REFERENCES organizations(id) ON DELETE CASCADE;
CREATE INDEX IF NOT EXISTS api_keys_member_idx
    ON api_keys (merchant_id, organization_member_wallet)
    WHERE organization_member_wallet IS NOT NULL;

-- snapshot: 20261220000400_payment_refunds.sql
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

-- snapshot: 20261221000000_api_key_scopes.sql
ALTER TABLE api_keys ADD COLUMN IF NOT EXISTS scopes JSONB;

-- snapshot: 20261221000100_domain_verification.sql
ALTER TABLE merchant_domains ADD COLUMN IF NOT EXISTS certificate_status VARCHAR(16) NOT NULL DEFAULT 'pending';
ALTER TABLE merchant_domains ADD COLUMN IF NOT EXISTS dns_verified_at TIMESTAMP WITH TIME ZONE;
ALTER TABLE merchant_domains ADD COLUMN IF NOT EXISTS last_checked_at TIMESTAMP WITH TIME ZONE;
ALTER TABLE merchant_domains ADD COLUMN IF NOT EXISTS last_error TEXT;

-- Pending claims do not block another merchant. Only a verified/active claim is unique.
CREATE UNIQUE INDEX IF NOT EXISTS merchant_domains_verified_hostname_idx
    ON merchant_domains (domain)
    WHERE verification_status IN ('verified', 'active');

-- snapshot: 20261221001000_secure_gift_passes.sql
ALTER TABLE gift_pass_batches ADD COLUMN IF NOT EXISTS amount_units NUMERIC;
ALTER TABLE gift_pass_batches ADD COLUMN IF NOT EXISTS token_contract_id VARCHAR(56);
ALTER TABLE gift_pass_batches ADD COLUMN IF NOT EXISTS destination_wallet VARCHAR(56);
ALTER TABLE gift_pass_batches ADD COLUMN IF NOT EXISTS payment_memo CHAR(64);
ALTER TABLE gift_pass_batches ADD COLUMN IF NOT EXISTS plan_name TEXT;
-- The old tables had no payment verifier. Those entries cannot establish paid entitlements.
UPDATE gift_pass_batches SET payment_status = 'invalidated', payment_tx_hash = NULL
    WHERE amount_units IS NULL;
UPDATE gift_pass_codes SET state = 'revoked'
    WHERE batch_id IN (SELECT id FROM gift_pass_batches WHERE payment_status <> 'confirmed');
ALTER TABLE gift_pass_codes DROP COLUMN IF EXISTS claim_url;
CREATE UNIQUE INDEX IF NOT EXISTS gift_pass_batches_confirmed_tx_idx
    ON gift_pass_batches (lower(payment_tx_hash)) WHERE payment_tx_hash IS NOT NULL;

-- Retain only non-secret audit metadata from the old, unverified schema.
CREATE TABLE IF NOT EXISTS gift_pass_legacy_audit (
    id UUID PRIMARY KEY,
    merchant_id UUID NOT NULL REFERENCES merchants(id) ON DELETE CASCADE,
    plan_name TEXT,
    months INTEGER,
    amount NUMERIC,
    created_at TIMESTAMPTZ,
    invalidated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
DO $$
BEGIN
    IF to_regclass('public.gift_passes') IS NOT NULL THEN
        INSERT INTO gift_pass_legacy_audit (id, merchant_id, plan_name, months, amount, created_at)
            SELECT id, merchant_id, plan_name, months, amount, created_at FROM gift_passes
            ON CONFLICT (id) DO NOTHING;
        DROP TABLE gift_passes;
    END IF;
END;
$$;

CREATE OR REPLACE FUNCTION confirm_paid_gift_batch(
    p_merchant_id UUID, p_batch_id UUID, p_tx_hash TEXT, p_code_hashes JSONB
) RETURNS JSONB LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
    b gift_pass_batches%ROWTYPE;
    code_row gift_pass_codes%ROWTYPE;
    hash TEXT;
    passes JSONB := '[]'::JSONB;
BEGIN
    SELECT * INTO b FROM gift_pass_batches
        WHERE id = p_batch_id AND merchant_id = p_merchant_id FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'gift_batch_not_found' USING ERRCODE = 'P0002'; END IF;
    IF b.payment_status <> 'pending' THEN
        RAISE EXCEPTION 'gift_batch_already_finalized' USING ERRCODE = '23505';
    END IF;
    IF b.amount_units IS NULL OR b.amount_units <= 0
        OR b.token_contract_id IS NULL OR b.destination_wallet IS NULL OR b.payment_memo IS NULL
        OR b.quantity NOT BETWEEN 1 AND 100 OR b.months NOT BETWEEN 1 AND 120
        OR p_tx_hash IS NULL OR p_code_hashes IS NULL
        OR p_tx_hash !~ '^[a-f0-9]{64}$'
        OR jsonb_typeof(p_code_hashes) <> 'array' THEN
        RAISE EXCEPTION 'invalid_gift_payment_evidence' USING ERRCODE = '23514';
    END IF;
    IF jsonb_array_length(p_code_hashes) <> b.quantity THEN
        RAISE EXCEPTION 'gift_code_count_mismatch' USING ERRCODE = '23514';
    END IF;
    UPDATE gift_pass_batches SET payment_status = 'confirmed',
        payment_tx_hash = p_tx_hash, paid_at = NOW() WHERE id = b.id;
    FOR hash IN SELECT jsonb_array_elements_text(p_code_hashes) LOOP
        IF hash IS NULL OR hash !~ '^[a-f0-9]{64}$' THEN
            RAISE EXCEPTION 'invalid_gift_code_hash' USING ERRCODE = '23514';
        END IF;
        INSERT INTO gift_pass_codes (
            batch_id, code_hash, merchant_id, plan_id, months, amount, expires_at
        ) VALUES (
            b.id, hash, b.merchant_id, b.plan_id, b.months,
            b.total_amount / b.quantity, NOW() + make_interval(months => GREATEST(b.months, 12))
        ) RETURNING * INTO code_row;
        passes := passes || jsonb_build_array((to_jsonb(code_row) - 'code_hash') || jsonb_build_object('plan_name', b.plan_name));
    END LOOP;
    RETURN jsonb_build_object('passes', passes);
END;
$$;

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
        WHERE plan_id = code_row.plan_id
          AND customer_wallet_address = p_wallet
          AND status <> 'cancelled'
        ORDER BY created_at DESC
        LIMIT 1
        FOR UPDATE;
    has_subscription := FOUND;
    base_date := GREATEST(COALESCE(subscription_row.next_billing_date, NOW()), NOW());
    prepaid_until := base_date + make_interval(secs => plan_row.interval_seconds::DOUBLE PRECISION * code_row.months);

    IF has_subscription THEN
        UPDATE subscriptions SET
            status = 'active',
            next_billing_date = prepaid_until,
            retry_count = 0,
            dunning_status = NULL,
            next_dunning_retry_at = NULL,
            last_failure = NULL,
            metadata = COALESCE(metadata, '{}'::jsonb) || jsonb_build_object(
                'gift_pass', jsonb_build_object('code_id', code_row.id, 'months', code_row.months, 'prepaid_until', prepaid_until)
            )
        WHERE id = subscription_row.id
        RETURNING * INTO subscription_row;
    ELSE
        INSERT INTO subscriptions (
            plan_id, customer_wallet_address, status, next_billing_date, agreed_usdc_amount, metadata
        ) VALUES (
            code_row.plan_id, p_wallet, 'active', prepaid_until, plan_row.usdc_amount,
            jsonb_build_object('gift_pass', jsonb_build_object('code_id', code_row.id, 'months', code_row.months, 'prepaid_until', prepaid_until))
        ) RETURNING * INTO subscription_row;
    END IF;

    INSERT INTO gift_pass_entitlements (
        gift_pass_code_id, gift_pass_batch_id, merchant_id, plan_id, subscription_id,
        recipient_wallet_address, months, amount, payment_tx_hash, starts_at, prepaid_until
    ) VALUES (
        code_row.id, code_row.batch_id, code_row.merchant_id, code_row.plan_id, subscription_row.id,
        p_wallet, code_row.months, code_row.amount, batch_row.payment_tx_hash, base_date, prepaid_until
    ) RETURNING id INTO entitlement_id;

    UPDATE gift_pass_codes SET state = 'claimed', claimed_by_wallet = p_wallet, claimed_at = NOW()
        WHERE id = code_row.id
        RETURNING * INTO code_row;
    RETURN (to_jsonb(code_row) - 'code_hash') || jsonb_build_object(
        'subscription_id', subscription_row.id,
        'entitlement_id', entitlement_id,
        'starts_at', base_date,
        'prepaid_until', prepaid_until,
        'next_billing_date', subscription_row.next_billing_date,
        'gift_payment_tx_hash', batch_row.payment_tx_hash
    );
END;
$$;

ALTER TABLE gift_pass_batches ENABLE ROW LEVEL SECURITY;
ALTER TABLE gift_pass_codes ENABLE ROW LEVEL SECURITY;
ALTER TABLE gift_pass_claim_rate_limits ENABLE ROW LEVEL SECURITY;
ALTER TABLE gift_pass_legacy_audit ENABLE ROW LEVEL SECURITY;
ALTER TABLE gift_pass_entitlements ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE gift_pass_batches, gift_pass_codes, gift_pass_claim_rate_limits, gift_pass_legacy_audit, gift_pass_entitlements FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON gift_pass_batches, gift_pass_codes, gift_pass_claim_rate_limits, gift_pass_legacy_audit, gift_pass_entitlements TO service_role;
REVOKE ALL ON FUNCTION confirm_paid_gift_batch(UUID, UUID, TEXT, JSONB), claim_paid_gift_pass(TEXT, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION confirm_paid_gift_batch(UUID, UUID, TEXT, JSONB), claim_paid_gift_pass(TEXT, TEXT) TO service_role;

-- snapshot: 20261221001100_plan_migrations.sql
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

-- snapshot: 20261221001200_webhook_delivery_evidence.sql
ALTER TABLE webhook_deliveries ADD COLUMN IF NOT EXISTS request_body TEXT;
ALTER TABLE webhook_deliveries ADD COLUMN IF NOT EXISTS response_headers JSONB;
ALTER TABLE webhook_deliveries ADD COLUMN IF NOT EXISTS latency_ms INTEGER CHECK (latency_ms >= 0);

-- snapshot: 20261221001300_paid_gift_entitlements.sql
-- The claim function and entitlement table are defined above with the secure gift snapshot.
-- END VERSIONED MIGRATION SNAPSHOT
