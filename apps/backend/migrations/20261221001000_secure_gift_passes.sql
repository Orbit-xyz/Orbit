-- Payment-backed, one-time gift codes (#465). No plaintext code or claim URL is stored.
-- migrate:up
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

CREATE OR REPLACE FUNCTION claim_paid_gift_pass(p_code_hash TEXT, p_wallet TEXT)
RETURNS JSONB LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE code_row gift_pass_codes%ROWTYPE;
BEGIN
    IF p_wallet IS NULL OR p_wallet !~ '^G[A-Z2-7]{55} state = 'claimed', claimed_by_wallet = p_wallet, claimed_at = NOW()
        WHERE c.code_hash = p_code_hash AND c.state = 'unclaimed' AND c.expires_at > NOW()
          AND EXISTS (SELECT 1 FROM gift_pass_batches b WHERE b.id = c.batch_id AND b.payment_status = 'confirmed')
        RETURNING c.* INTO code_row;
    IF NOT FOUND THEN RETURN NULL; END IF;
    RETURN to_jsonb(code_row) - 'code_hash';
END;
$$;

ALTER TABLE gift_pass_batches ENABLE ROW LEVEL SECURITY;
ALTER TABLE gift_pass_codes ENABLE ROW LEVEL SECURITY;
ALTER TABLE gift_pass_claim_rate_limits ENABLE ROW LEVEL SECURITY;
ALTER TABLE gift_pass_legacy_audit ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE gift_pass_batches, gift_pass_codes, gift_pass_claim_rate_limits, gift_pass_legacy_audit FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON gift_pass_batches, gift_pass_codes, gift_pass_claim_rate_limits, gift_pass_legacy_audit TO service_role;
REVOKE ALL ON FUNCTION confirm_paid_gift_batch(UUID, UUID, TEXT, JSONB), claim_paid_gift_pass(TEXT, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION confirm_paid_gift_batch(UUID, UUID, TEXT, JSONB), claim_paid_gift_pass(TEXT, TEXT) TO service_role;

-- migrate:down
DROP FUNCTION IF EXISTS claim_paid_gift_pass(TEXT, TEXT);
DROP FUNCTION IF EXISTS confirm_paid_gift_batch(UUID, UUID, TEXT, JSONB);
DROP INDEX IF EXISTS gift_pass_batches_confirmed_tx_idx;
DROP TABLE IF EXISTS gift_pass_legacy_audit;
ALTER TABLE gift_pass_codes ADD COLUMN IF NOT EXISTS claim_url VARCHAR(2048);
ALTER TABLE gift_pass_batches DROP COLUMN IF EXISTS plan_name;
ALTER TABLE gift_pass_batches DROP COLUMN IF EXISTS payment_memo;
ALTER TABLE gift_pass_batches DROP COLUMN IF EXISTS destination_wallet;
ALTER TABLE gift_pass_batches DROP COLUMN IF EXISTS token_contract_id;
ALTER TABLE gift_pass_batches DROP COLUMN IF EXISTS amount_units;
-- Discarded plaintext legacy codes and URLs are intentionally not recoverable.
 THEN RETURN NULL; END IF;
    UPDATE gift_pass_codes c SET state = 'claimed', claimed_by_wallet = p_wallet, claimed_at = NOW()
        WHERE c.code_hash = p_code_hash AND c.state = 'unclaimed' AND c.expires_at > NOW()
          AND EXISTS (SELECT 1 FROM gift_pass_batches b WHERE b.id = c.batch_id AND b.payment_status = 'confirmed')
        RETURNING c.* INTO code_row;
    IF NOT FOUND THEN RETURN NULL; END IF;
    RETURN to_jsonb(code_row) - 'code_hash';
END;
$$;

ALTER TABLE gift_pass_batches ENABLE ROW LEVEL SECURITY;
ALTER TABLE gift_pass_codes ENABLE ROW LEVEL SECURITY;
ALTER TABLE gift_pass_claim_rate_limits ENABLE ROW LEVEL SECURITY;
ALTER TABLE gift_pass_legacy_audit ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE gift_pass_batches, gift_pass_codes, gift_pass_claim_rate_limits, gift_pass_legacy_audit FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON gift_pass_batches, gift_pass_codes, gift_pass_claim_rate_limits, gift_pass_legacy_audit TO service_role;
REVOKE ALL ON FUNCTION confirm_paid_gift_batch(UUID, UUID, TEXT, JSONB), claim_paid_gift_pass(TEXT, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION confirm_paid_gift_batch(UUID, UUID, TEXT, JSONB), claim_paid_gift_pass(TEXT, TEXT) TO service_role;

-- migrate:down
DROP FUNCTION IF EXISTS claim_paid_gift_pass(TEXT, TEXT);
DROP FUNCTION IF EXISTS confirm_paid_gift_batch(UUID, UUID, TEXT, JSONB);
DROP INDEX IF EXISTS gift_pass_batches_confirmed_tx_idx;
DROP TABLE IF EXISTS gift_pass_legacy_audit;
ALTER TABLE gift_pass_codes ADD COLUMN IF NOT EXISTS claim_url VARCHAR(2048);
ALTER TABLE gift_pass_batches DROP COLUMN IF EXISTS plan_name;
ALTER TABLE gift_pass_batches DROP COLUMN IF EXISTS payment_memo;
ALTER TABLE gift_pass_batches DROP COLUMN IF EXISTS destination_wallet;
ALTER TABLE gift_pass_batches DROP COLUMN IF EXISTS token_contract_id;
ALTER TABLE gift_pass_batches DROP COLUMN IF EXISTS amount_units;
-- Discarded plaintext legacy codes and URLs are intentionally not recoverable.
