-- External billing reconciliation audit table (#Task 3)

-- migrate:up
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

-- migrate:down
DROP TABLE IF EXISTS billing_reconciliations;
