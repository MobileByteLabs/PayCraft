-- 263: close SECURITY DEFINER functions that anyone holding the public anon key could run.
--
-- Audit of every public SECURITY DEFINER function executable by `anon` (47). Most are the SDK
-- surface and gate on an API key or a device token. These did not gate on anything:
--   rotate_api_key(user, mode[, tenant])  trusted a caller-supplied user id: anyone knowing an
--                                         admin's id and an app's id could rotate that app's key.
--   billing_canary_webhook_verdicts()     returned every owner's email.
--   tenant_revenue_metrics / tenant_providers_mode_readiness   any app's revenue and provider
--                                         state by app id alone.
--   entitlement_* helpers, tenant_api_key_verify   internal; only other definer functions and
--                                         the service role call them.

-- 1. Internal only: the service role and other definer functions (which run as owner) keep access.
DO $$
DECLARE f regprocedure;
BEGIN
  FOR f IN
    SELECT p.oid::regprocedure FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public' AND p.proname IN (
      'rotate_api_key', 'billing_canary_webhook_verdicts', 'tenant_api_key_verify',
      'entitlement_activity_earned_today', 'entitlement_ad_earned_today',
      'entitlement_currency_config', 'entitlement_currency_of', 'entitlement_subject_is_verified',
      'entitlement_subject_of_token', 'entitlement_subject_of_verified_token')
  LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, anon, authenticated', f);
    EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO service_role', f);
  END LOOP;
END $$;

REVOKE ALL ON FUNCTION store_notification_last_received(text, text) FROM PUBLIC, anon;

-- 2. Who may read one app's data: the service role, a direct database session (scripts, tests —
--    PostgREST always connects as `authenticator`), or a signed-in member of that app.
CREATE OR REPLACE FUNCTION _require_tenant_reader(p_tenant_id uuid) RETURNS void
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public AS $$
BEGIN
  IF session_user <> 'authenticator' OR auth.role() = 'service_role' THEN RETURN; END IF;
  IF EXISTS (SELECT 1 FROM tenant_admins WHERE tenant_id = p_tenant_id AND user_id = auth.uid()) THEN RETURN; END IF;
  RAISE EXCEPTION 'forbidden' USING ERRCODE = '42501';
END $$;
REVOKE ALL ON FUNCTION _require_tenant_reader(uuid) FROM PUBLIC, anon, authenticated;

-- 3. The two per-app reads keep their name and shape; the original body moves behind the check.
DO $$ BEGIN
  IF to_regprocedure('public.tenant_revenue_metrics_unchecked(uuid, timestamptz, timestamptz)') IS NULL THEN
    ALTER FUNCTION tenant_revenue_metrics(uuid, timestamptz, timestamptz) RENAME TO tenant_revenue_metrics_unchecked;
  END IF;
END $$;
REVOKE ALL ON FUNCTION tenant_revenue_metrics_unchecked(uuid, timestamptz, timestamptz) FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION tenant_revenue_metrics(
  p_tenant_id uuid, p_since timestamptz DEFAULT (now() - '30 days'::interval), p_until timestamptz DEFAULT now()
) RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public AS $$
BEGIN
  PERFORM _require_tenant_reader(p_tenant_id);
  RETURN tenant_revenue_metrics_unchecked(p_tenant_id, p_since, p_until);
END $$;
REVOKE ALL ON FUNCTION tenant_revenue_metrics(uuid, timestamptz, timestamptz) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION tenant_revenue_metrics(uuid, timestamptz, timestamptz) TO authenticated, service_role;

DO $$ BEGIN
  IF to_regprocedure('public.tenant_providers_mode_readiness_unchecked(uuid)') IS NULL THEN
    ALTER FUNCTION tenant_providers_mode_readiness(uuid) RENAME TO tenant_providers_mode_readiness_unchecked;
  END IF;
END $$;
REVOKE ALL ON FUNCTION tenant_providers_mode_readiness_unchecked(uuid) FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION tenant_providers_mode_readiness(p_tenant_id uuid)
RETURNS TABLE(provider text, auth_kind text, is_active boolean, live_ready boolean, test_ready boolean,
              live_detail text, test_detail text, test_mechanism text, human_action text,
              manual_steps jsonb, console_url text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  PERFORM _require_tenant_reader(p_tenant_id);
  RETURN QUERY SELECT * FROM tenant_providers_mode_readiness_unchecked(p_tenant_id);
END $$;
REVOKE ALL ON FUNCTION tenant_providers_mode_readiness(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION tenant_providers_mode_readiness(uuid) TO authenticated, service_role;
