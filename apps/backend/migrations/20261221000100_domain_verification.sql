-- DNS and certificate state for custom checkout domains (#474).

-- migrate:up
ALTER TABLE merchant_domains ADD COLUMN IF NOT EXISTS certificate_status VARCHAR(16) NOT NULL DEFAULT 'pending';
ALTER TABLE merchant_domains ADD COLUMN IF NOT EXISTS dns_verified_at TIMESTAMP WITH TIME ZONE;
ALTER TABLE merchant_domains ADD COLUMN IF NOT EXISTS last_checked_at TIMESTAMP WITH TIME ZONE;
ALTER TABLE merchant_domains ADD COLUMN IF NOT EXISTS last_error TEXT;

-- Pending claims do not block another merchant. Only a verified/active claim is unique.
CREATE UNIQUE INDEX IF NOT EXISTS merchant_domains_verified_hostname_idx
    ON merchant_domains (domain)
    WHERE verification_status IN ('verified', 'active');

-- migrate:down
DROP INDEX IF EXISTS merchant_domains_verified_hostname_idx;
ALTER TABLE merchant_domains DROP COLUMN IF EXISTS last_error;
ALTER TABLE merchant_domains DROP COLUMN IF EXISTS last_checked_at;
ALTER TABLE merchant_domains DROP COLUMN IF EXISTS dns_verified_at;
ALTER TABLE merchant_domains DROP COLUMN IF EXISTS certificate_status;
