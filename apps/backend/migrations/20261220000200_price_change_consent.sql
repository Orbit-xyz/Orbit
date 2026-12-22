-- #500: scheduled price changes reach existing subscribers only with their consent.
--
-- The amount actually charged lives in each customer's vault, so a plan price
-- change cannot reach them by itself. Each subscription now keeps the price it
-- agreed to (agreed_usdc_amount). It changes only after the customer signs the
-- new vault terms and get_vault confirms them; the reconciler also aligns it with
-- the vault. Reports and MRR use it instead of the plan's current price.

-- migrate:up
ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS agreed_usdc_amount NUMERIC
    CHECK (agreed_usdc_amount IS NULL OR agreed_usdc_amount > 0);
-- Existing USDC subscriptions: the price they subscribed at. Where a plan price was
-- already raised without consent, the vault still holds the old amount and the
-- reconciler corrects agreed_usdc_amount from get_vault on its next run.
UPDATE subscriptions s
   SET agreed_usdc_amount = CASE
           WHEN s.coupon_id IS NOT NULL AND s.promotion_currency = 'USDC' AND s.promotion_discounted_amount > 0
           THEN s.promotion_discounted_amount
           ELSE p.usdc_amount END
  FROM plans p
 WHERE p.id = s.plan_id
   AND s.agreed_usdc_amount IS NULL
   AND (p.currency IS NULL OR p.currency = 'USDC')
   AND p.usdc_amount > 0;

-- What happens to a customer who does not answer: keep paying the old price, or end the subscription
ALTER TABLE plan_price_schedules ADD COLUMN IF NOT EXISTS non_response_action VARCHAR(16) NOT NULL DEFAULT 'keep_old_price'
    CHECK (non_response_action IN ('keep_old_price', 'cancel'));

ALTER TABLE plan_price_reauthorizations ADD COLUMN IF NOT EXISTS transaction_hash VARCHAR(128);
ALTER TABLE plan_price_reauthorizations ADD COLUMN IF NOT EXISTS customer_notified_at TIMESTAMP WITH TIME ZONE;
-- Set when a pending request expires: 'kept_old_price' or 'cancelled'
ALTER TABLE plan_price_reauthorizations ADD COLUMN IF NOT EXISTS resolution VARCHAR(32)
    CHECK (resolution IS NULL OR resolution IN ('kept_old_price', 'cancelled'));

-- MRR from the amounts customers actually pay, not the plan's current price
CREATE OR REPLACE FUNCTION merchant_analytics_overview(
    p_merchant_id UUID, p_start TIMESTAMPTZ, p_end TIMESTAMPTZ
) RETURNS JSONB
LANGUAGE sql STABLE SECURITY INVOKER SET search_path = public AS $$
  WITH merchant_subs AS (
    SELECT s.status, s.created_at, p.currency,
           COALESCE(s.agreed_usdc_amount, p.usdc_amount) AS usdc_amount, p.interval_seconds
      FROM subscriptions s
      JOIN plans p ON p.id = s.plan_id
     WHERE p.merchant_id = p_merchant_id
  ),
  subscriber_totals AS (
    SELECT
      count(*) FILTER (WHERE status = 'active')::integer AS active_count,
      count(*) FILTER (WHERE created_at >= p_start AND created_at < p_end)::integer AS new_count,
      count(*) FILTER (WHERE created_at >= p_start - (p_end - p_start) AND created_at < p_start)::integer AS previous_count,
      COALESCE(sum(CASE
          WHEN status = 'active' AND (currency IS NULL OR currency = 'USDC')
            AND interval_seconds > 0 AND usdc_amount >= 0
          THEN usdc_amount::numeric * 2629800 / interval_seconds
          ELSE 0::numeric END), 0::numeric) AS mrr_units,
      count(*) FILTER (WHERE status = 'active' AND
          (currency IS DISTINCT FROM 'USDC' AND currency IS NOT NULL
           OR usdc_amount IS NULL OR interval_seconds IS NULL OR interval_seconds <= 0))::integer AS excluded_count
    FROM merchant_subs
  ),
  settled AS (
    SELECT settled_at, amount_usdc_units::numeric AS amount
      FROM payment_transactions
     WHERE merchant_id = p_merchant_id AND status = 'settled'
  ),
  revenue_totals AS (
    SELECT COALESCE(sum(amount), 0::numeric) AS all_time,
           COALESCE(sum(amount) FILTER (WHERE settled_at >= p_start AND settled_at < p_end), 0::numeric) AS in_range
    FROM settled
  ),
  grouped AS (
    SELECT (settled_at AT TIME ZONE 'UTC')::date AS day,
           sum(amount) AS units
      FROM settled
     WHERE settled_at >= p_start AND settled_at < p_end
     GROUP BY (settled_at AT TIME ZONE 'UTC')::date
  )
  SELECT jsonb_build_object(
      'active_subscribers', st.active_count,
      'new_subscribers', st.new_count,
      'previous_new_subscribers', st.previous_count,
      'mrr_usdc_units', round(st.mrr_units)::text,
      'mrr_incomplete', (st.excluded_count > 0),
      'settled_volume_usdc_units', rt.all_time::text,
      'period_settled_usdc_units', rt.in_range::text,
      'points', COALESCE((SELECT jsonb_agg(jsonb_build_object(
          'date', g.day::text, 'amount_usdc_units', g.units::text) ORDER BY g.day) FROM grouped g), '[]'::jsonb)
  )
  FROM subscriber_totals st CROSS JOIN revenue_totals rt;
$$;
REVOKE ALL ON FUNCTION merchant_analytics_overview(UUID, TIMESTAMPTZ, TIMESTAMPTZ) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION merchant_analytics_overview(UUID, TIMESTAMPTZ, TIMESTAMPTZ) TO service_role;

-- migrate:down
-- Restore merchant_analytics_overview on plan prices before the column goes
CREATE OR REPLACE FUNCTION merchant_analytics_overview(
    p_merchant_id UUID, p_start TIMESTAMPTZ, p_end TIMESTAMPTZ
) RETURNS JSONB
LANGUAGE sql STABLE SECURITY INVOKER SET search_path = public AS $$
  WITH merchant_subs AS (
    SELECT s.status, s.created_at, p.currency, p.usdc_amount, p.interval_seconds
      FROM subscriptions s
      JOIN plans p ON p.id = s.plan_id
     WHERE p.merchant_id = p_merchant_id
  ),
  subscriber_totals AS (
    SELECT
      count(*) FILTER (WHERE status = 'active')::integer AS active_count,
      count(*) FILTER (WHERE created_at >= p_start AND created_at < p_end)::integer AS new_count,
      count(*) FILTER (WHERE created_at >= p_start - (p_end - p_start) AND created_at < p_start)::integer AS previous_count,
      COALESCE(sum(CASE
          WHEN status = 'active' AND (currency IS NULL OR currency = 'USDC')
            AND interval_seconds > 0 AND usdc_amount >= 0
          THEN usdc_amount::numeric * 2629800 / interval_seconds
          ELSE 0::numeric END), 0::numeric) AS mrr_units,
      count(*) FILTER (WHERE status = 'active' AND
          (currency IS DISTINCT FROM 'USDC' AND currency IS NOT NULL
           OR usdc_amount IS NULL OR interval_seconds IS NULL OR interval_seconds <= 0))::integer AS excluded_count
    FROM merchant_subs
  ),
  settled AS (
    SELECT settled_at, amount_usdc_units::numeric AS amount
      FROM payment_transactions
     WHERE merchant_id = p_merchant_id AND status = 'settled'
  ),
  revenue_totals AS (
    SELECT COALESCE(sum(amount), 0::numeric) AS all_time,
           COALESCE(sum(amount) FILTER (WHERE settled_at >= p_start AND settled_at < p_end), 0::numeric) AS in_range
    FROM settled
  ),
  grouped AS (
    SELECT (settled_at AT TIME ZONE 'UTC')::date AS day,
           sum(amount) AS units
      FROM settled
     WHERE settled_at >= p_start AND settled_at < p_end
     GROUP BY (settled_at AT TIME ZONE 'UTC')::date
  )
  SELECT jsonb_build_object(
      'active_subscribers', st.active_count,
      'new_subscribers', st.new_count,
      'previous_new_subscribers', st.previous_count,
      'mrr_usdc_units', round(st.mrr_units)::text,
      'mrr_incomplete', (st.excluded_count > 0),
      'settled_volume_usdc_units', rt.all_time::text,
      'period_settled_usdc_units', rt.in_range::text,
      'points', COALESCE((SELECT jsonb_agg(jsonb_build_object(
          'date', g.day::text, 'amount_usdc_units', g.units::text) ORDER BY g.day) FROM grouped g), '[]'::jsonb)
  )
  FROM subscriber_totals st CROSS JOIN revenue_totals rt;
$$;
REVOKE ALL ON FUNCTION merchant_analytics_overview(UUID, TIMESTAMPTZ, TIMESTAMPTZ) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION merchant_analytics_overview(UUID, TIMESTAMPTZ, TIMESTAMPTZ) TO service_role;
ALTER TABLE plan_price_reauthorizations DROP COLUMN IF EXISTS resolution;
ALTER TABLE plan_price_reauthorizations DROP COLUMN IF EXISTS customer_notified_at;
ALTER TABLE plan_price_reauthorizations DROP COLUMN IF EXISTS transaction_hash;
ALTER TABLE plan_price_schedules DROP COLUMN IF EXISTS non_response_action;
ALTER TABLE subscriptions DROP COLUMN IF EXISTS agreed_usdc_amount;
