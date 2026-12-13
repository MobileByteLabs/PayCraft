-- 244_alert_tuning_overrides_daily_digest.sql
-- Two additive alert-tuning knobs the owner controls per app:
--   #5 tenants.alert_overrides — per-tenant threshold overrides (RAISE a floor to cut noise on a high-volume
--      app). The engine reads them and drops candidates below the tenant's own floor before alerting. Lowering
--      below the global SQL floor is out of scope (the aggregate pre-filters on the global floor).
--   #7 tenant_alert_prefs.digest_daily — the abandon/decline digests arrive once a day (the previous whole UTC
--      day) instead of hourly. The engine routes each tenant to exactly one cadence.
-- Additive only: no existing function is dropped; 229's hourly summaries are untouched.

-- ── #5. Per-tenant threshold overrides ────────────────────────────────────────────────────────────────────
ALTER TABLE public.tenants ADD COLUMN IF NOT EXISTS alert_overrides JSONB NOT NULL DEFAULT '{}'::jsonb;

-- Tenants that have set at least one override (knob name → number). service_role only (the edge client).
CREATE OR REPLACE FUNCTION public.alert_threshold_overrides()
RETURNS TABLE (tenant_id UUID, overrides JSONB)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT id, alert_overrides FROM public.tenants WHERE alert_overrides <> '{}'::jsonb;
$$;
REVOKE ALL ON FUNCTION public.alert_threshold_overrides() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.alert_threshold_overrides() TO service_role;

-- ── #7. Daily digest cadence ──────────────────────────────────────────────────────────────────────────────
ALTER TABLE public.tenant_alert_prefs ADD COLUMN IF NOT EXISTS digest_daily BOOLEAN NOT NULL DEFAULT FALSE;

-- The tenants on the daily cadence (the engine excludes them from the hourly digests and includes them in the
-- daily ones). service_role only.
CREATE OR REPLACE FUNCTION public.attempt_daily_digest_tenants()
RETURNS TABLE (tenant_id UUID)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT tenant_id FROM public.tenant_alert_prefs WHERE digest_daily;
$$;
REVOKE ALL ON FUNCTION public.attempt_daily_digest_tenants() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.attempt_daily_digest_tenants() TO service_role;

-- The daily digest covers the previous whole UTC day [d-1, d) of p_now, per tenant — 229's hourly body with a
-- day window instead of an hour window.
CREATE OR REPLACE FUNCTION public.attempt_daily_outcome_summary(p_now TIMESTAMPTZ, p_state TEXT)
RETURNS TABLE (tenant_id UUID, count INT, window_start TIMESTAMPTZ, window_end TIMESTAMPTZ,
               by_provider JSONB, by_plan JSONB, top_codes JSONB, reasons JSONB)
LANGUAGE plpgsql SECURITY DEFINER STABLE SET search_path = public AS $$
DECLARE
  v_end   TIMESTAMPTZ := date_trunc('day', p_now AT TIME ZONE 'UTC') AT TIME ZONE 'UTC';
  v_start TIMESTAMPTZ := v_end - interval '1 day';
BEGIN
  IF auth.role() IS DISTINCT FROM 'service_role' THEN
    RAISE EXCEPTION 'forbidden' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
  WITH w AS (
    SELECT a.tenant_id, a.provider::TEXT AS provider, COALESCE(a.plan::TEXT, '(none)') AS plan,
           COALESCE(a.error_code, a.error_class) AS code, a.error_class, a.error_code, c.country
      FROM checkout_attempts a
      LEFT JOIN LATERAL (
        SELECT e.country FROM paywall_events e
         WHERE a.attempt_id IS NOT NULL AND e.attempt_id = a.attempt_id AND e.tenant_id = a.tenant_id
           AND e.country IS NOT NULL
         ORDER BY e.occurred_at LIMIT 1
      ) c ON TRUE
     WHERE a.state = p_state AND a.tenant_id IS NOT NULL
       AND a.closed_at >= v_start AND a.closed_at < v_end
  )
  SELECT w.tenant_id, count(*)::INT, v_start, v_end,
         (SELECT jsonb_object_agg(x.provider, x.n) FROM (SELECT provider, count(*) n FROM w w2 WHERE w2.tenant_id = w.tenant_id GROUP BY provider) x),
         (SELECT jsonb_object_agg(x.plan, x.n) FROM (SELECT plan, count(*) n FROM w w2 WHERE w2.tenant_id = w.tenant_id GROUP BY plan) x),
         COALESCE((SELECT jsonb_object_agg(x.code, x.n) FROM (
             SELECT code, count(*) n FROM w w2 WHERE w2.tenant_id = w.tenant_id AND code IS NOT NULL
              GROUP BY code ORDER BY count(*) DESC, code LIMIT 5) x), '{}'::jsonb),
         COALESCE((SELECT jsonb_agg(jsonb_build_object('error_class', x.error_class, 'error_code', x.error_code,
                                                       'provider', x.provider, 'count', x.n, 'countries', x.countries)
                                    ORDER BY x.n DESC, x.error_class, x.error_code) FROM (
             SELECT w2.error_class, w2.error_code, min(w2.provider) AS provider, count(*)::INT AS n,
                    COALESCE(jsonb_agg(DISTINCT w2.country) FILTER (WHERE w2.country IS NOT NULL), '[]'::jsonb) AS countries
               FROM w w2 WHERE w2.tenant_id = w.tenant_id
              GROUP BY w2.error_class, w2.error_code
              ORDER BY count(*) DESC, w2.error_class, w2.error_code LIMIT 8) x), '[]'::jsonb)
    FROM w
   GROUP BY w.tenant_id
   ORDER BY w.tenant_id;
END;
$$;

CREATE OR REPLACE FUNCTION public.attempt_daily_abandon_summary(p_now TIMESTAMPTZ DEFAULT now())
RETURNS TABLE (tenant_id UUID, count INT, window_start TIMESTAMPTZ, window_end TIMESTAMPTZ,
               by_provider JSONB, by_plan JSONB, top_codes JSONB, reasons JSONB)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT * FROM attempt_daily_outcome_summary(p_now, 'abandoned')
$$;
CREATE OR REPLACE FUNCTION public.attempt_daily_decline_summary(p_now TIMESTAMPTZ DEFAULT now())
RETURNS TABLE (tenant_id UUID, count INT, window_start TIMESTAMPTZ, window_end TIMESTAMPTZ,
               by_provider JSONB, by_plan JSONB, top_codes JSONB, reasons JSONB)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT * FROM attempt_daily_outcome_summary(p_now, 'failed')
$$;
REVOKE ALL ON FUNCTION public.attempt_daily_outcome_summary(TIMESTAMPTZ, TEXT) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.attempt_daily_abandon_summary(TIMESTAMPTZ) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.attempt_daily_decline_summary(TIMESTAMPTZ) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.attempt_daily_outcome_summary(TIMESTAMPTZ, TEXT) TO service_role;
GRANT EXECUTE ON FUNCTION public.attempt_daily_abandon_summary(TIMESTAMPTZ) TO service_role;
GRANT EXECUTE ON FUNCTION public.attempt_daily_decline_summary(TIMESTAMPTZ) TO service_role;
