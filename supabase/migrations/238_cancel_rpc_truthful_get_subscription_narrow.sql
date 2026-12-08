-- 238 — two anon SDK RPCs stop doing harm, without breaking any shipped app (hardening after 235–237, 2026-12-08).
--
-- 1. cancel_subscription(provider, subscription_id, api_key) — anon since 108 — NO LONGER CHANGES ANYTHING.
--    For a PSP subscription it only set PayCraft's own `cancel_at_period_end`; nothing reached Stripe or Razorpay,
--    so the provider kept billing while the app showed "cancelled". It also took no device token: anyone holding
--    an app's publishable key and a subscription id could mark someone else's plan as cancelling. It now returns
--    FALSE for every provider — the same "not accepted" answer stores already got, which the SDK surfaces instead
--    of a false confirmation. A real cancel reaches the provider through `subscription-cancel` (a VERIFIED device,
--    235) or `POST /v1/subscribers/cancel` (the app's server key, 237). No shipped SDK calls those yet; the next SDK
--    release moves manageSubscription onto them.
--
-- 2. get_subscription(server_token, api_key) returned the WHOLE `subscriptions` row — provider_customer_id,
--    provider_subscription_id, tenant_id, subject_id — to any device registered with the subscriber's email. Neither
--    SDK reads those (KMP SubscriptionDto / web WebSubscription decode id, email, provider, plan, status, period,
--    cancel and trial fields), so they are dropped from the answer. Same lookup as 155, same row order, same grants.
--
-- Idempotent (DROP IF EXISTS is needed: a function's return type cannot be changed in place).

-- ── 1. cancel_subscription: truthful no-op ──────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.cancel_subscription(
  p_provider        TEXT,
  p_subscription_id TEXT,
  p_api_key         TEXT
)
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  PERFORM resolve_tenant(p_api_key);   -- still raises on an invalid/inactive key, as before
  RETURN false;                        -- 238: never accepted here — see the header
END;
$$;

COMMENT ON FUNCTION public.cancel_subscription(TEXT, TEXT, TEXT) IS
  'SDK (legacy): always FALSE since 238 — it could only flag the row locally while the provider kept billing, and '
  'it took no device token. Real cancel: functions/v1/subscription-cancel (verified device) or '
  'POST /v1/subscribers/cancel (server key, subscribers:write).';

-- ── 2. get_subscription: same rows, no provider / tenant / subject ids ─────────────────────────
DROP FUNCTION IF EXISTS public.get_subscription(TEXT, TEXT);
CREATE FUNCTION public.get_subscription(p_server_token TEXT, p_api_key TEXT)
RETURNS TABLE (
  id                   UUID,
  email                TEXT,
  provider             TEXT,
  plan                 TEXT,
  status               TEXT,
  current_period_start TIMESTAMPTZ,
  current_period_end   TIMESTAMPTZ,
  cancel_at_period_end BOOLEAN,
  created_at           TIMESTAMPTZ,
  updated_at           TIMESTAMPTZ,
  mode                 TEXT,
  trial_start          TIMESTAMPTZ,
  trial_end            TIMESTAMPTZ,
  pending_plan         TEXT,
  plan_changes_at      TIMESTAMPTZ,
  country              TEXT
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_tenant_id UUID;
  v_email     TEXT;
  v_mode      TEXT;
  v_subject   UUID;
BEGIN
  v_tenant_id := resolve_tenant(p_api_key);

  SELECT d.email, d.mode, d.subject_id INTO v_email, v_mode, v_subject
    FROM registered_devices d
   WHERE d.device_token = p_server_token
     AND d.is_active = true
     AND (d.tenant_id IS NOT DISTINCT FROM v_tenant_id);

  IF v_email IS NULL THEN
    RETURN;
  END IF;

  RETURN QUERY
    SELECT s.id, s.email, s.provider, s.plan, s.status, s.current_period_start, s.current_period_end,
           s.cancel_at_period_end, s.created_at, s.updated_at, s.mode, s.trial_start, s.trial_end,
           s.pending_plan, s.plan_changes_at, s.country
      FROM subscriptions s
     WHERE ((v_subject IS NOT NULL AND s.subject_id = v_subject) OR s.email = lower(v_email))
       AND s.status IN ('active', 'trialing', 'past_due')
       AND s.mode = v_mode
       AND (s.tenant_id IS NOT DISTINCT FROM v_tenant_id)
     ORDER BY s.current_period_end DESC NULLS LAST, s.updated_at DESC;
END;
$$;

REVOKE EXECUTE ON FUNCTION public.get_subscription(TEXT, TEXT) FROM PUBLIC;
GRANT  EXECUTE ON FUNCTION public.get_subscription(TEXT, TEXT) TO anon, authenticated, service_role;

COMMENT ON FUNCTION public.get_subscription(TEXT, TEXT) IS
  'SDK: the device''s live subscription(s), newest first (155 lookup). Since 238 without provider / customer / '
  'tenant / subject ids — no SDK reads them, and the device may only have claimed the email.';
