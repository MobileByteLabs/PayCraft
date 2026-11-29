-- 229_alert_failure_reasons.sql
--
-- The hourly payment digests said "1 payment declined — Reasons: query_3": every failed attempt was called a
-- decline and the cause was a raw store code. Most were not declines at all (Google Play billing unavailable on
-- the buyer's phone, a network error), so the alert pointed at the wrong problem.
--
-- The digest summary now also returns `reasons`: one entry per (error_class, error_code) with its count and the
-- buyers' countries, so attempt-alerts can explain each cause in words (_shared/failure-reason.ts) and say
-- where it happened. Its return type changes, so the three functions are dropped and re-created.

DROP FUNCTION IF EXISTS public.attempt_hourly_abandon_summary(TIMESTAMPTZ);
DROP FUNCTION IF EXISTS public.attempt_hourly_decline_summary(TIMESTAMPTZ);
DROP FUNCTION IF EXISTS public.attempt_hourly_outcome_summary(TIMESTAMPTZ, TEXT);

-- The hourly digests cover the previous whole UTC hour [h-1, h) of p_now, per tenant.
CREATE FUNCTION public.attempt_hourly_outcome_summary(p_now TIMESTAMPTZ, p_state TEXT)
RETURNS TABLE (tenant_id UUID, count INT, window_start TIMESTAMPTZ, window_end TIMESTAMPTZ,
               by_provider JSONB, by_plan JSONB, top_codes JSONB, reasons JSONB)
LANGUAGE plpgsql
SECURITY DEFINER
STABLE
SET search_path = public
AS $$
DECLARE
  v_end   TIMESTAMPTZ := date_trunc('hour', p_now AT TIME ZONE 'UTC') AT TIME ZONE 'UTC';
  v_start TIMESTAMPTZ := v_end - interval '1 hour';
BEGIN
  IF auth.role() IS DISTINCT FROM 'service_role' THEN
    RAISE EXCEPTION 'forbidden' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
  WITH w AS (
    SELECT a.tenant_id, a.provider::TEXT AS provider, COALESCE(a.plan::TEXT, '(none)') AS plan,
           COALESCE(a.error_code, a.error_class) AS code, a.error_class, a.error_code, c.country
      FROM checkout_attempts a
      -- The country the attempt was made from: its first paywall event's (212's payment_attempts_geo join).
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

CREATE FUNCTION public.attempt_hourly_abandon_summary(p_now TIMESTAMPTZ DEFAULT now())
RETURNS TABLE (tenant_id UUID, count INT, window_start TIMESTAMPTZ, window_end TIMESTAMPTZ,
               by_provider JSONB, by_plan JSONB, top_codes JSONB, reasons JSONB)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT * FROM attempt_hourly_outcome_summary(p_now, 'abandoned')
$$;

CREATE FUNCTION public.attempt_hourly_decline_summary(p_now TIMESTAMPTZ DEFAULT now())
RETURNS TABLE (tenant_id UUID, count INT, window_start TIMESTAMPTZ, window_end TIMESTAMPTZ,
               by_provider JSONB, by_plan JSONB, top_codes JSONB, reasons JSONB)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT * FROM attempt_hourly_outcome_summary(p_now, 'failed')
$$;

REVOKE ALL ON FUNCTION public.attempt_hourly_outcome_summary(TIMESTAMPTZ, TEXT) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.attempt_hourly_abandon_summary(TIMESTAMPTZ) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.attempt_hourly_decline_summary(TIMESTAMPTZ) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.attempt_hourly_outcome_summary(TIMESTAMPTZ, TEXT) TO service_role;
GRANT EXECUTE ON FUNCTION public.attempt_hourly_abandon_summary(TIMESTAMPTZ) TO service_role;
GRANT EXECUTE ON FUNCTION public.attempt_hourly_decline_summary(TIMESTAMPTZ) TO service_role;
