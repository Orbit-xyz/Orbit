-- #486: member API keys are bound to the organization that issued them, so a
-- key's role is looked up in that organization and its keys can be revoked
-- when the member is removed. Keys without a member wallet act as owner.

-- migrate:up
ALTER TABLE api_keys ADD COLUMN IF NOT EXISTS organization_id UUID REFERENCES organizations(id) ON DELETE CASCADE;
CREATE INDEX IF NOT EXISTS api_keys_member_idx
    ON api_keys (merchant_id, organization_member_wallet)
    WHERE organization_member_wallet IS NOT NULL;

-- migrate:down
DROP INDEX IF EXISTS api_keys_member_idx;
ALTER TABLE api_keys DROP COLUMN IF EXISTS organization_id;
