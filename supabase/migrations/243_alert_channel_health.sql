-- 243_alert_channel_health.sql
-- Meta-alert source: an app whose owner alerts are not getting through. attempt-alerts (engine.ts) raises a
-- 'channel_health' alert (tenant_alerts / alert_deliveries, migration 211) when, over the last window, the app
-- had alerts to deliver and EVERY external-channel delivery (email / slack / webhook / telegram — NOT inbox)
-- failed, with none delivered. The dashboard inbox always shows it (tenant_alerts is read directly), and any
-- channel that still works also receives it; 'channel_health' itself is excluded so it can never feed back on
-- its own failed deliveries. 'channel_health' has no tenant_alert_prefs column on purpose — tenant_alert_record's
-- CASE falls to ELSE TRUE, so an owner can never turn off the one alert that says their alerts are broken.
-- Read-only aggregate, service_role only (the edge function's client), like every other attempt_alert_* source.

-- Allow the new meta-alert kind on tenant_alerts (233's current CHECK shape + 'channel_health').
ALTER TABLE public.tenant_alerts DROP CONSTRAINT IF EXISTS tenant_alerts_shape;
ALTER TABLE public.tenant_alerts ADD CONSTRAINT tenant_alerts_shape CHECK (
      kind IN ('paid_not_granted', 'webhook_sig_fail', 'webhook_proc_fail', 'failure_rate_spike',
               'abandon_digest', 'decline_digest', 'limit_warn', 'limit_hit', 'webhook_fail', 'sub_expiry',
               'ai_insight', 'channel_test', 'release_regression', 'sign_in_failing', 'paywall_silent',
               'billing_issue', 'channel_health')
  AND severity IN ('critical', 'digest')
  AND length(dedupe_key) BETWEEN 1 AND 200
  AND length(title) BETWEEN 1 AND 200
  AND length(body) <= 4000
);

CREATE OR REPLACE FUNCTION public.alert_channel_health(
  p_now        TIMESTAMPTZ,
  p_window_min INT,
  p_min_alerts INT
) RETURNS TABLE (
  tenant_id         UUID,
  alerts            INT,
  failed_deliveries INT,
  channels          TEXT[],
  first_at          TIMESTAMPTZ,
  last_at           TIMESTAMPTZ
)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  WITH recent AS (
    SELECT a.tenant_id, d.alert_id, d.channel, d.status, a.created_at
      FROM alert_deliveries d
      JOIN tenant_alerts a ON a.id = d.alert_id
     WHERE a.created_at >= p_now - make_interval(mins => p_window_min)
       AND a.kind <> 'channel_health'     -- never alert about failing to deliver the alert-health alert
       AND d.channel <> 'inbox'           -- inbox always "works"; only external delivery can go blind
  )
  SELECT r.tenant_id,
         count(DISTINCT r.alert_id)::INT                  AS alerts,
         count(*) FILTER (WHERE r.status = 'failed')::INT AS failed_deliveries,
         array_agg(DISTINCT r.channel ORDER BY r.channel) AS channels,
         min(r.created_at)                                AS first_at,
         max(r.created_at)                                AS last_at
    FROM recent r
   GROUP BY r.tenant_id
  HAVING count(DISTINCT r.alert_id) >= p_min_alerts
     AND count(*) FILTER (WHERE r.status = 'failed') >= 1
     AND count(*) FILTER (WHERE r.status = 'sent')   = 0;   -- not one external delivery got through
$$;

REVOKE ALL ON FUNCTION public.alert_channel_health(TIMESTAMPTZ, INT, INT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.alert_channel_health(TIMESTAMPTZ, INT, INT) TO service_role;
