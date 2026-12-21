-- Persist merchant custom checkout domains (#407).
-- migrate:up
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

-- migrate:down
DROP TABLE IF EXISTS merchant_domains;
