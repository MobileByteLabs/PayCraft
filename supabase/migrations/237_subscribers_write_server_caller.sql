-- 237 — an app's SERVER may change or cancel a subscriber's plan (scope `subscribers:write`).
--
-- WHY
-- 235 made device-side change/cancel require a verified device. An app without verified sign-in (SoReelX,
-- 2026-12-08) authenticates its users itself, on its own backend, and its `pcsk_` key could only READ
-- subscribers — paying users had to email to switch plans. This adds the server-to-server door:
--   POST /v1/subscribers/change-plan  { email, plan, mode }   ┐ dashboard Management API, scope subscribers:write,
--   POST /v1/subscribers/cancel       { email, mode }         ┘ forwarded to subscription-change / -cancel
-- The edge functions re-verify the pcsk_ key and the scope themselves (tenant_api_key_verify) and find the
-- subscription by tenant + email here. A `pcsk_` key is a server secret, never shipped in a client, so the
-- app's backend vouching for "this is my user" is the trust model — exactly like allowance:refund (189).
--
-- Idempotent.

-- ── 1. the scope ────────────────────────────────────────────────────────────────────────────────
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'tenant_api_keys_scopes_known') THEN
    ALTER TABLE tenant_api_keys DROP CONSTRAINT tenant_api_keys_scopes_known;
  END IF;
  ALTER TABLE tenant_api_keys ADD CONSTRAINT tenant_api_keys_scopes_known CHECK (
    scopes <@ ARRAY[
      'providers:read', 'products:read', 'products:sync', 'readiness:read', 'tenant:read',
      'subscribers:read', 'coupons:read', 'paywall:read', 'audit:read', 'webhooks:read',
      'products:write', 'paywall:write', 'providers:write', 'apps:read', 'apps:provision',
      'keys:rotate', 'apps:write', 'onboarding:read', 'onboarding:write',
      'allowance:refund',
      'analytics:write',
      -- added by 237
      'subscribers:write'
    ]::TEXT[]
  );
END $$;

-- ── 2. the subscriber's live subscription, by tenant + email (same columns as 197's caller) ────
CREATE OR REPLACE FUNCTION public.subscription_server_caller(p_tenant_id UUID, p_email TEXT, p_mode TEXT)
RETURNS TABLE (subscription_id UUID, tenant_id UUID, email TEXT, provider TEXT, provider_subscription_id TEXT,
               plan TEXT, pending_plan TEXT, plan_changes_at TIMESTAMPTZ, mode TEXT, current_period_end TIMESTAMPTZ)
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF p_tenant_id IS NULL OR coalesce(btrim(p_email), '') = '' OR p_mode NOT IN ('live', 'test') THEN
    RAISE EXCEPTION 'tenant, email and mode (live|test) are required' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  RETURN QUERY
  SELECT s.id, s.tenant_id, s.email, s.provider, s.provider_subscription_id,
         subscription_effective_plan(s.id), s.pending_plan, s.plan_changes_at, s.mode, s.current_period_end
    FROM subscriptions s
   WHERE s.tenant_id = p_tenant_id
     AND lower(s.email) = lower(btrim(p_email))
     AND s.mode = p_mode
     AND s.status IN ('active', 'trialing') AND s.current_period_end > now()
   ORDER BY s.current_period_end DESC
   LIMIT 1;
END $$;

REVOKE EXECUTE ON FUNCTION public.subscription_server_caller(UUID, TEXT, TEXT) FROM PUBLIC, anon, authenticated;
GRANT  EXECUTE ON FUNCTION public.subscription_server_caller(UUID, TEXT, TEXT) TO service_role;

COMMENT ON FUNCTION public.subscription_server_caller(UUID, TEXT, TEXT) IS
  'The subscriber''s live subscription for a SERVER-initiated change or cancel (237, pcsk_ key with '
  'subscribers:write). Callers must have authenticated the key and resolved the tenant first.';
