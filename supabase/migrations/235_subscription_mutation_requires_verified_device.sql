-- 235 — changing or cancelling a subscription needs a VERIFIED device.
--
-- THE HOLE THIS CLOSES
-- `subscription-change` and `subscription-cancel` find "the caller's subscription" through
-- `subscription_change_caller` (197), which joins registered_devices → subscriptions on subject OR
-- email and never asks whether the device proved who it is. `register_device(p_email, …)` is granted
-- to anon and the publishable key ships in every app, so:
--
--   register_device(p_email: 'victim@example.com') → server_token
--     → subscription-cancel  → the victim's plan is cancelled at period end
--     → subscription-change  → the victim's plan is switched (Stripe invoices the proration to their card)
--
-- Reported by the SoReelX integration on 2026-12-07 (test mode, nothing charged or changed).
--
-- WHY A NEW FUNCTION AND NOT A GATE INSIDE 197's
-- `allowance_status` (198) reads the plan through `subscription_change_caller` for display. Gating that
-- function would blank the plan for every unverified ReelExport user. Reading your plan is not the hole;
-- moving money is. So 197's lookup stays for reads, and both mutating functions move to
-- `subscription_mutation_caller`, which refuses any device that has not verified its identity.
--
-- WHAT THIS BREAKS, DELIBERATELY
-- A tenant without verified sign-in (no `auth_issuer_url`, 162) can no longer change or cancel from the
-- device: from the server's side its users are indistinguishable from an attacker who typed their email.
-- Such an app changes plans from ITS server with a `pcsk_` key (`/v1/subscribers/...`, subscribers:write)
-- where the app authenticates the user itself, or sends the buyer to the provider's own portal.
--
-- Idempotent.

CREATE OR REPLACE FUNCTION public.subscription_mutation_caller(p_server_token TEXT, p_api_key TEXT)
RETURNS TABLE (subscription_id UUID, tenant_id UUID, email TEXT, provider TEXT, provider_subscription_id TEXT,
               plan TEXT, pending_plan TEXT, plan_changes_at TIMESTAMPTZ, mode TEXT, current_period_end TIMESTAMPTZ)
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_tenant   UUID;
  v_verified BOOLEAN;
BEGIN
  v_tenant := resolve_tenant(p_api_key);
  IF v_tenant IS NULL THEN
    RAISE EXCEPTION 'unknown or inactive api key' USING ERRCODE = 'invalid_authorization_specification';
  END IF;

  SELECT d.identity_verified INTO v_verified
    FROM registered_devices d
   WHERE d.device_token = p_server_token AND d.is_active AND d.tenant_id IS NOT DISTINCT FROM v_tenant
   LIMIT 1;
  IF v_verified IS NULL THEN
    RAISE EXCEPTION 'unknown or inactive device token' USING ERRCODE = 'invalid_authorization_specification';
  END IF;
  IF NOT v_verified THEN
    RAISE EXCEPTION 'device identity not verified — sign in with a verified identity to change or cancel a subscription'
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  RETURN QUERY
  SELECT c.* FROM subscription_change_caller(p_server_token, p_api_key) c;
END $$;

REVOKE EXECUTE ON FUNCTION public.subscription_mutation_caller(TEXT, TEXT) FROM PUBLIC, anon, authenticated;
GRANT  EXECUTE ON FUNCTION public.subscription_mutation_caller(TEXT, TEXT) TO service_role;

COMMENT ON FUNCTION public.subscription_mutation_caller(TEXT, TEXT) IS
  'The caller''s live subscription for a CHANGE or CANCEL (235). Raises for an unknown key or token '
  '(→ 401) and 42501 for a device that never verified its identity (→ 403 identity_not_verified). '
  'Reads use subscription_change_caller (197).';
