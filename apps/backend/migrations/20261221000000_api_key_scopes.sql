-- Persist the least-privilege scopes selected when a merchant creates an API key.
-- NULL means an older/bootstrap key with the legacy unrestricted behavior.

-- migrate:up
ALTER TABLE api_keys ADD COLUMN IF NOT EXISTS scopes JSONB;

-- migrate:down
ALTER TABLE api_keys DROP COLUMN IF EXISTS scopes;
