-- Per-link branding sent by the dashboard checkout customizer (#393).
-- migrate:up
ALTER TABLE payment_links
    ADD COLUMN IF NOT EXISTS headline VARCHAR(160),
    ADD COLUMN IF NOT EXISTS logo_url TEXT,
    ADD COLUMN IF NOT EXISTS terms_url TEXT;

-- migrate:down
ALTER TABLE payment_links
    DROP COLUMN IF EXISTS headline,
    DROP COLUMN IF EXISTS logo_url,
    DROP COLUMN IF EXISTS terms_url;
