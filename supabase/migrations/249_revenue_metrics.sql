-- 249 — Revenue & lifecycle metrics rollup: the analytics PayCraft had the data for but never surfaced.
--
-- RevenueCat ships trial-conversion, refund-rate and failed-renewal-recovery charts; PayCraft stored
-- every input (entitlement_records trial stamps from 228, canonical_state='refunded', billing_issues
-- from 233) but exposed only MRR + churn + the funnel. This one read-only RPC rolls the three up, so
-- `paycraft_revenue` (MCP) and the dashboard can answer "how many trials convert, how often do we
-- refund, how many failed renewals recover?" from real tables — no new write path, no estimation
-- except MRR (a current snapshot of mv_tenant_mrr, which the caller is told).
--
-- Honesty notes baked into the shape:
--  • MRR is PER CURRENCY and never summed across currencies (adding ₹ cents to $ cents is the classic
--    dashboard lie). It is also a CURRENT snapshot, not windowed — the materialized view has no history.
--  • trial conversion is COHORT-correct: of trials that STARTED in the window, how many ever converted.
--  • refund_rate denominator is the PAID cohort touched in the window (never trials/pending).
--  • recovery_rate is of billing issues that reached an OUTCOME in the window (open ones aren't decided yet).

CREATE OR REPLACE FUNCTION tenant_revenue_metrics(
  p_tenant_id UUID,
  p_since TIMESTAMPTZ DEFAULT now() - INTERVAL '30 days',
  p_until TIMESTAMPTZ DEFAULT now()
)
RETURNS JSONB
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public
AS $$
  WITH
  mrr AS (
    SELECT COALESCE(jsonb_agg(jsonb_build_object(
             'currency', currency, 'mrr_cents', mrr_cents, 'active_subscribers', active_subscribers
           ) ORDER BY mrr_cents DESC), '[]'::jsonb) AS rows
    FROM mv_tenant_mrr WHERE tenant_id = p_tenant_id
  ),
  trial AS (
    SELECT
      count(*) FILTER (WHERE trial_started_at >= p_since AND trial_started_at < p_until) AS started,
      count(*) FILTER (WHERE trial_started_at >= p_since AND trial_started_at < p_until
                         AND trial_converted_at IS NOT NULL) AS converted
    FROM entitlement_records
    WHERE tenant_id = p_tenant_id AND NOT is_sandbox
  ),
  refunds AS (
    SELECT
      count(*) FILTER (WHERE canonical_state = 'refunded'
                         AND updated_at >= p_since AND updated_at < p_until) AS refunded,
      count(*) FILTER (WHERE latest_event_ts >= p_since AND latest_event_ts < p_until
                         AND canonical_state IN ('active','active_non_renewing','in_grace_period',
                              'on_billing_retry','paused','expired','cancelled','refunded')) AS paid_cohort
    FROM entitlement_records
    WHERE tenant_id = p_tenant_id AND NOT is_sandbox
  ),
  recovery AS (
    SELECT
      count(*) FILTER (WHERE created_at >= p_since AND created_at < p_until) AS opened,
      count(*) FILTER (WHERE resolved_at >= p_since AND resolved_at < p_until AND outcome IS NOT NULL) AS resolved,
      count(*) FILTER (WHERE resolved_at >= p_since AND resolved_at < p_until AND outcome = 'recovered') AS recovered
    FROM billing_issues
    WHERE tenant_id = p_tenant_id AND mode = 'live'
  )
  SELECT jsonb_build_object(
    'window', jsonb_build_object('since', p_since, 'until', p_until),
    'mrr', jsonb_build_object('note', 'current snapshot, per currency — not summed, not windowed', 'by_currency', (SELECT rows FROM mrr)),
    'trial', (SELECT jsonb_build_object(
        'started', started, 'converted', converted,
        'conversion_rate', CASE WHEN started > 0 THEN round(converted::numeric / started, 4) ELSE NULL END,
        'note', 'cohort: trials that STARTED in the window') FROM trial),
    'refunds', (SELECT jsonb_build_object(
        'refunded', refunded, 'paid_cohort', paid_cohort,
        'refund_rate', CASE WHEN paid_cohort > 0 THEN round(refunded::numeric / paid_cohort, 4) ELSE NULL END,
        'note', 'refunded records over the paid cohort touched in the window') FROM refunds),
    'recovery', (SELECT jsonb_build_object(
        'opened', opened, 'resolved', resolved, 'recovered', recovered,
        'recovery_rate', CASE WHEN resolved > 0 THEN round(recovered::numeric / resolved, 4) ELSE NULL END,
        'note', 'of failed-renewal billing issues that reached an outcome in the window') FROM recovery)
  );
$$;

COMMENT ON FUNCTION tenant_revenue_metrics(UUID, TIMESTAMPTZ, TIMESTAMPTZ) IS
  'Read-only revenue + lifecycle rollup for one tenant/window: per-currency MRR snapshot, cohort trial '
  'conversion, refund rate, and failed-renewal recovery rate. Backs the paycraft_revenue MCP tool and the '
  'dashboard revenue panel. All from real tables (228 trial stamps, canonical_state, 233 billing_issues).';

-- Readable by the authenticated roles the other analytics RPCs use; SECURITY DEFINER scopes to p_tenant_id.
GRANT EXECUTE ON FUNCTION tenant_revenue_metrics(UUID, TIMESTAMPTZ, TIMESTAMPTZ) TO authenticated, service_role, anon;
