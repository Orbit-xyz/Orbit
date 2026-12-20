-- Customer-requested retry of a failed recurring pull (#490).
--
-- A past-due customer can ask the recurring pull worker to try the failed
-- billing cycle again from the customer portal. The re-arm is atomic and only
-- applies to a cycle in state 'failed' (or one that was never attempted), so a
-- cycle that settled, or one whose transaction is still in flight, is never
-- pulled a second time. customer_retry_requested_at rate-limits retries per
-- cycle across every backend instance.

-- migrate:up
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

-- migrate:down
DROP FUNCTION IF EXISTS rearm_recurring_pull_cycle(VARCHAR, TIMESTAMP WITH TIME ZONE, UUID, VARCHAR, BOOLEAN, INTEGER);
ALTER TABLE recurring_pull_executions DROP COLUMN IF EXISTS customer_retry_requested_at;
