-- Persist gift passes and merchant/contractor tax compliance data (#408).
-- migrate:up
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

-- migrate:down
DROP TABLE IF EXISTS contractor_tax_records;
DROP TABLE IF EXISTS merchant_tax_profiles;
DROP TABLE IF EXISTS gift_passes;
