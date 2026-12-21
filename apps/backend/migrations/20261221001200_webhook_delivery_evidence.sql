-- Real webhook test and delivery evidence (#467).
-- migrate:up
ALTER TABLE webhook_deliveries ADD COLUMN IF NOT EXISTS request_body TEXT;
ALTER TABLE webhook_deliveries ADD COLUMN IF NOT EXISTS response_headers JSONB;
ALTER TABLE webhook_deliveries ADD COLUMN IF NOT EXISTS latency_ms INTEGER CHECK (latency_ms >= 0);

-- migrate:down
ALTER TABLE webhook_deliveries DROP COLUMN IF EXISTS latency_ms;
ALTER TABLE webhook_deliveries DROP COLUMN IF EXISTS response_headers;
ALTER TABLE webhook_deliveries DROP COLUMN IF EXISTS request_body;
