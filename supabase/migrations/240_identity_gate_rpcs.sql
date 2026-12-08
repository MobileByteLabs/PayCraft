-- 240 — every RPC that trusts a device token asks _identity_gate (239) before answering an unverified device.
--
-- Each function below is its CURRENT definition (the latest CREATE OR REPLACE, taken verbatim from the database)
-- with only the lines marked `-- 240` added. Signatures, volatility, SECURITY DEFINER, search_path and grants are
-- unchanged (CREATE OR REPLACE keeps the ACL), so installed SDKs call exactly what they called before.
--
-- Under off and warn every answer is byte-identical to today's (warn also records the would-refuse row via the
-- gate). Under enforce an UNVERIFIED device gets each surface's own "nothing for you" answer (GOAL D7):
--   is_premium / entitlement_owns → false · check_premium_with_device → {is_premium:false, token_valid:true} with
--   no bound email · get_active_devices → [] · transfer_to_device / sign_out_device / revoke_device →
--   {…:false, reason:'identity_not_verified'} · get_billing_issue → the row without hosted_invoice_url ·
--   entitlement_subject_of_verified_token (balances + every allowance RPC via _allowance_caller) → 42501.
-- has_active_subscription / get_entitlements take no device token, so there is no verified axis: the KEY's app
-- mode alone decides (false / no rows under enforce); service_role callers (edge functions) are unaffected.
-- A verified device is never refused. 235 / 236 hard gates are untouched (D9).
--
-- Idempotent (CREATE OR REPLACE only).

-- ── is_premium — 203:33 + gate (enforce: false) ──
CREATE OR REPLACE FUNCTION public.is_premium(p_server_token text, p_api_key text DEFAULT NULL::text)
 RETURNS boolean
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
    v_tenant_id UUID;
    v_email     TEXT;
    v_mode      TEXT;
    v_subject   UUID;
BEGIN
    v_tenant_id := resolve_tenant(p_api_key);

    SELECT email, mode, subject_id INTO v_email, v_mode, v_subject
    FROM registered_devices
    WHERE device_token = p_server_token
      AND is_active = true
      AND (tenant_id IS NOT DISTINCT FROM v_tenant_id);

    IF v_email IS NULL THEN
        RETURN false;
    END IF;
    IF NOT _identity_gate(v_tenant_id, p_server_token, 'is_premium') THEN RETURN false; END IF;   -- 240

    RETURN EXISTS (
        SELECT 1 FROM subscriptions s
        WHERE ((v_subject IS NOT NULL AND s.subject_id = v_subject) OR s.email = lower(v_email))
          AND s.status IN ('active', 'trialing')
          AND s.mode = v_mode
          AND s.current_period_end > now()
          AND (s.tenant_id IS NOT DISTINCT FROM v_tenant_id)
    ) OR public._store_entitlement_premium_in_mode(v_tenant_id, v_email, v_mode);
END;
$function$;

-- ── check_premium_with_device — 203:68 + gate (enforce: not premium, no bound email) ──
CREATE OR REPLACE FUNCTION public.check_premium_with_device(p_server_token text, p_api_key text DEFAULT NULL::text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
    v_tenant_id  UUID;
    v_email      TEXT;
    v_mode       TEXT;
    v_subject    UUID;
    v_is_premium BOOLEAN;
BEGIN
    v_tenant_id := resolve_tenant(p_api_key);

    UPDATE registered_devices
    SET last_seen_at = now()
    WHERE device_token = p_server_token
      AND is_active = true
      AND (tenant_id IS NOT DISTINCT FROM v_tenant_id)
    RETURNING email, mode, subject_id INTO v_email, v_mode, v_subject;

    IF v_email IS NULL THEN
        RETURN jsonb_build_object('is_premium', false, 'token_valid', false);
    END IF;
    IF NOT _identity_gate(v_tenant_id, p_server_token, 'check_premium') THEN                       -- 240
        RETURN jsonb_build_object('is_premium', false, 'token_valid', true);   -- no bound email (D7)
    END IF;

    SELECT EXISTS (
        SELECT 1 FROM subscriptions s
        WHERE ((v_subject IS NOT NULL AND s.subject_id = v_subject) OR s.email = lower(v_email))
          AND s.status IN ('active', 'trialing')
          AND s.mode = v_mode
          AND s.current_period_end > now()
          AND (s.tenant_id IS NOT DISTINCT FROM v_tenant_id)
    ) OR public._store_entitlement_premium_in_mode(v_tenant_id, v_email, v_mode) INTO v_is_premium;

    RETURN jsonb_build_object('is_premium', v_is_premium, 'token_valid', true, 'email', lower(v_email));
END;
$function$;

-- ── entitlement_owns — 160:41 + gate (enforce: false) ──
CREATE OR REPLACE FUNCTION public.entitlement_owns(p_server_token text, p_api_key text, p_sku text)
 RETURNS boolean
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
    v_tenant  UUID;
    v_subject UUID;
    v_email   TEXT;
    v_mode    TEXT;
BEGIN
    v_tenant := resolve_tenant(p_api_key);
    IF v_tenant IS NULL THEN
        RAISE EXCEPTION 'unknown or inactive api key' USING ERRCODE = 'invalid_authorization_specification';
    END IF;

    SELECT email, mode, subject_id INTO v_email, v_mode, v_subject
    FROM registered_devices
    WHERE device_token = p_server_token
      AND is_active = true
      AND (tenant_id IS NOT DISTINCT FROM v_tenant);

    -- Not registered yet is "owns nothing", not an error: a signed-out browser of the store is an
    -- ordinary state. FALSE is also the safe default — it offers the product for sale rather than
    -- unlocking content nobody paid for.
    IF v_email IS NULL THEN
        RETURN false;
    END IF;
    IF NOT _identity_gate(v_tenant, p_server_token, 'entitlement_owns') THEN RETURN false; END IF;  -- 240

    RETURN EXISTS (
        SELECT 1 FROM subscriptions s
        WHERE ((v_subject IS NOT NULL AND s.subject_id = v_subject) OR s.email = lower(v_email))
          AND s.plan = p_sku
          AND s.status IN ('active', 'trialing', 'active_non_renewing')
          AND (s.current_period_end IS NULL OR s.current_period_end > now())
          AND s.mode = v_mode
          AND (s.tenant_id IS NOT DISTINCT FROM v_tenant)
    );
END;
$function$;

-- ── get_billing_issue — 233:64 + gate (enforce: row kept, hosted_invoice_url NULL) ──
CREATE OR REPLACE FUNCTION public.get_billing_issue(p_server_token text, p_api_key text DEFAULT NULL::text)
 RETURNS TABLE(provider text, plan text, hosted_invoice_url text, first_failed_at timestamp with time zone, resolve_by timestamp with time zone, failure_count integer)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
    v_tenant_id UUID;
    v_email     TEXT;
    v_mode      TEXT;
    v_subject   UUID;
    v_allowed   BOOLEAN;
BEGIN
    v_tenant_id := resolve_tenant(p_api_key);

    SELECT d.email, d.mode, d.subject_id INTO v_email, v_mode, v_subject
    FROM registered_devices d
    WHERE d.device_token = p_server_token
      AND d.is_active = true
      AND (d.tenant_id IS NOT DISTINCT FROM v_tenant_id);
    IF v_email IS NULL THEN RETURN; END IF;
    v_allowed := _identity_gate(v_tenant_id, p_server_token, 'get_billing_issue');                  -- 240

    RETURN QUERY
        SELECT b.provider, b.plan, CASE WHEN v_allowed THEN b.hosted_invoice_url END, b.first_failed_at, b.resolve_by, b.failure_count
        FROM billing_issues b
        WHERE b.resolved_at IS NULL
          AND b.mode = COALESCE(v_mode, 'live')
          AND (b.tenant_id IS NOT DISTINCT FROM v_tenant_id)
          AND (b.email = lower(v_email)
               OR (v_subject IS NOT NULL AND b.provider_subscription_id IN (
                     SELECT s.provider_subscription_id FROM subscriptions s WHERE s.subject_id = v_subject)))
        ORDER BY b.last_failed_at DESC
        LIMIT 1;
END;
$function$;

-- ── transfer_to_device — 178:144 + gate (enforce: identity_not_verified) ──
CREATE OR REPLACE FUNCTION public.transfer_to_device(p_server_token text, p_new_device_token text, p_api_key text DEFAULT NULL::text, p_replace_device text DEFAULT NULL::text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
    v_tenant_id UUID;
    v_email     TEXT;
    v_mode      TEXT;
    v_max       INT;
    v_active    INT;
    v_rows      INT;
BEGIN
    v_tenant_id := resolve_tenant(p_api_key);
    SELECT email, mode INTO v_email, v_mode
    FROM registered_devices
    WHERE device_token = p_server_token
      AND (tenant_id IS NOT DISTINCT FROM v_tenant_id);
    IF v_email IS NULL THEN
        RETURN jsonb_build_object('transferred', false, 'reason', 'invalid_token');
    END IF;
    IF NOT _identity_gate(v_tenant_id, p_server_token, 'transfer_to_device') THEN                   -- 240
        RETURN jsonb_build_object('transferred', false, 'reason', 'identity_not_verified');
    END IF;
    IF p_server_token != p_new_device_token THEN
        IF NOT EXISTS (
            SELECT 1 FROM registered_devices
            WHERE device_token = p_new_device_token
              AND lower(email) = lower(v_email)
              AND mode = v_mode
              AND (tenant_id IS NOT DISTINCT FROM v_tenant_id)
        ) THEN
            RETURN jsonb_build_object('transferred', false, 'reason', 'new_token_not_found');
        END IF;
    END IF;
    SELECT COALESCE(max_active_devices, 1) INTO v_max FROM tenants WHERE id = v_tenant_id;
    v_max := COALESCE(v_max, 1);

    IF p_replace_device IS NOT NULL THEN
        -- Sign out exactly the device the buyer chose — only ever one of THIS account's active devices.
        UPDATE registered_devices
        SET is_active = false, revoked_at = now(), revoked_by = 'transfer'
        WHERE id::text = p_replace_device
          AND lower(email) = lower(v_email)
          AND mode = v_mode
          AND is_active = true
          AND device_token != p_new_device_token
          AND (tenant_id IS NOT DISTINCT FROM v_tenant_id);
        IF NOT FOUND THEN
            RETURN jsonb_build_object('transferred', false, 'reason', 'replace_not_found');
        END IF;
    END IF;

    -- Make room: sign out the least-recently-seen devices until the new one fits the limit. With a
    -- choice above this is normally a no-op; with no choice and a limit of 1 it is the old "all others".
    SELECT count(*) INTO v_active
    FROM registered_devices
    WHERE lower(email) = lower(v_email) AND mode = v_mode AND is_active = true
      AND device_token != p_new_device_token
      AND (tenant_id IS NOT DISTINCT FROM v_tenant_id);
    IF v_active >= v_max THEN
        UPDATE registered_devices
        SET is_active = false, revoked_at = now(), revoked_by = 'transfer'
        WHERE id IN (
            SELECT id FROM registered_devices
            WHERE lower(email) = lower(v_email) AND mode = v_mode AND is_active = true
              AND device_token != p_new_device_token
              AND (tenant_id IS NOT DISTINCT FROM v_tenant_id)
            ORDER BY COALESCE(last_seen_at, registered_at) ASC
            LIMIT (v_active - v_max + 1)
        );
    END IF;

    UPDATE registered_devices
    SET is_active = true
    WHERE device_token = p_new_device_token
      AND lower(email) = lower(v_email)
      AND (tenant_id IS NOT DISTINCT FROM v_tenant_id)
    RETURNING 1 INTO v_rows;
    IF v_rows IS NULL THEN
        RETURN jsonb_build_object('transferred', false, 'reason', 'activation_failed');
    END IF;
    RETURN jsonb_build_object('transferred', true);
END;
$function$;

-- ── get_active_devices — 178:241 + gate (enforce: []) ──
CREATE OR REPLACE FUNCTION public.get_active_devices(p_server_token text, p_api_key text DEFAULT NULL::text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
    v_tenant_id UUID;
    v_email     TEXT;
    v_mode      TEXT;
    v_max       INT;
BEGIN
    v_tenant_id := resolve_tenant(p_api_key);
    SELECT email, mode INTO v_email, v_mode
    FROM registered_devices
    WHERE device_token = p_server_token
      AND is_active = true
      AND (tenant_id IS NOT DISTINCT FROM v_tenant_id);
    IF v_email IS NULL THEN
        RETURN '[]'::jsonb;
    END IF;
    IF NOT _identity_gate(v_tenant_id, p_server_token, 'get_active_devices') THEN RETURN '[]'::jsonb; END IF;  -- 240
    SELECT COALESCE(max_active_devices, 1) INTO v_max FROM tenants WHERE id = v_tenant_id;
    RETURN COALESCE((
        SELECT jsonb_agg(jsonb_build_object(
            'device_ref',    id::text,
            'this_device',   device_token = p_server_token,
            -- the account's seat count, the same on every row (the list stays a plain array)
            'max_devices',   COALESCE(v_max, 1),
            'platform',      platform,
            'device_name',   device_name,
            'registered_at', registered_at,
            'last_seen_at',  last_seen_at
        ) ORDER BY (device_token = p_server_token) DESC, COALESCE(last_seen_at, registered_at) DESC)
        FROM registered_devices
        WHERE lower(email) = lower(v_email)
          AND mode         = v_mode
          AND is_active    = true
          AND (tenant_id IS NOT DISTINCT FROM v_tenant_id)
    ), '[]'::jsonb);
END;
$function$;

-- ── sign_out_device — 178:287 + gate (enforce: identity_not_verified) ──
CREATE OR REPLACE FUNCTION public.sign_out_device(p_server_token text, p_device_ref text, p_api_key text DEFAULT NULL::text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
    v_tenant_id UUID;
    v_email     TEXT;
    v_mode      TEXT;
BEGIN
    v_tenant_id := resolve_tenant(p_api_key);
    -- Only an ACTIVE device of the account may sign devices out (itself included).
    SELECT email, mode INTO v_email, v_mode
    FROM registered_devices
    WHERE device_token = p_server_token
      AND is_active = true
      AND (tenant_id IS NOT DISTINCT FROM v_tenant_id);
    IF v_email IS NULL THEN
        RETURN jsonb_build_object('signed_out', false, 'reason', 'invalid_token');
    END IF;
    IF NOT _identity_gate(v_tenant_id, p_server_token, 'sign_out_device') THEN                      -- 240
        RETURN jsonb_build_object('signed_out', false, 'reason', 'identity_not_verified');
    END IF;
    UPDATE registered_devices
    SET is_active = false, revoked_at = now(), revoked_by = 'user'
    WHERE id::text = p_device_ref
      AND lower(email) = lower(v_email)
      AND mode = v_mode
      AND is_active = true
      AND (tenant_id IS NOT DISTINCT FROM v_tenant_id);
    IF NOT FOUND THEN
        RETURN jsonb_build_object('signed_out', false, 'reason', 'device_not_found');
    END IF;
    RETURN jsonb_build_object('signed_out', true);
END;
$function$;

-- ── revoke_device — 016:314 + gate (enforce: identity_not_verified) ──
CREATE OR REPLACE FUNCTION public.revoke_device(p_server_token text, p_target_token text, p_api_key text DEFAULT NULL::text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
    v_tenant_id UUID;
    v_email     TEXT;
    v_mode      TEXT;
BEGIN
    v_tenant_id := resolve_tenant(p_api_key);

    SELECT email, mode INTO v_email, v_mode
    FROM registered_devices
    WHERE device_token = p_server_token
      AND is_active = true
      AND (tenant_id IS NOT DISTINCT FROM v_tenant_id);

    IF v_email IS NULL THEN
        RETURN jsonb_build_object('revoked', false, 'reason', 'invalid_token');
    END IF;
    IF NOT _identity_gate(v_tenant_id, p_server_token, 'revoke_device') THEN                        -- 240
        RETURN jsonb_build_object('revoked', false, 'reason', 'identity_not_verified');
    END IF;

    UPDATE registered_devices
    SET is_active  = false,
        revoked_at = now(),
        revoked_by = 'user'
    WHERE device_token = p_target_token
      AND lower(email) = lower(v_email)
      AND mode         = v_mode
      AND (tenant_id IS NOT DISTINCT FROM v_tenant_id);

    RETURN jsonb_build_object('revoked', FOUND);
END;
$function$;

-- ── entitlement_subject_of_verified_token — 162:79, condition widened to "not verified AND (subject verified OR enforce)" ──
CREATE OR REPLACE FUNCTION public.entitlement_subject_of_verified_token(p_server_token text, p_tenant uuid)
 RETURNS uuid
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_subject  UUID;
  v_devverif BOOLEAN;
BEGIN
  SELECT subject_id, identity_verified INTO v_subject, v_devverif
  FROM registered_devices
  WHERE device_token = p_server_token
    AND is_active = true
    AND (tenant_id IS NOT DISTINCT FROM p_tenant)
  LIMIT 1;

  IF v_subject IS NULL THEN
    RETURN NULL;
  END IF;

  IF NOT v_devverif AND (entitlement_subject_is_verified(v_subject)
                         OR NOT _identity_gate(p_tenant, p_server_token, 'balance')) THEN   -- 240
    RAISE EXCEPTION
      'device identity not verified for a verified subject — re-register with an identity token'
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  RETURN v_subject;
END;
$function$;

-- ── has_active_subscription — 182:22; no device token, so the KEY's app mode alone decides (D7) ──
CREATE OR REPLACE FUNCTION public.has_active_subscription(p_email text, p_api_key text)
 RETURNS boolean
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
    v_tenant_id UUID := resolve_tenant(p_api_key);
    v_mode      TEXT;
BEGIN
    IF p_email IS NULL OR btrim(p_email) = '' THEN
        RETURN false;
    END IF;
    IF auth.role() IS DISTINCT FROM 'service_role' AND _identity_mode(v_tenant_id) = 'enforce' THEN  -- 240
        RETURN false;
    END IF;
    -- The key's own mode: a test-mode subscription must not block a live purchase, nor vice versa.
    SELECT CASE WHEN api_key_live = p_api_key THEN 'live' ELSE 'test' END INTO v_mode
    FROM tenants WHERE id = v_tenant_id;

    RETURN EXISTS (
        SELECT 1 FROM subscriptions s
        WHERE s.email = lower(btrim(p_email))
          AND s.status IN ('active', 'trialing')
          AND (v_mode IS NULL OR s.mode = v_mode)
          AND s.current_period_end > now()
          AND (s.tenant_id IS NOT DISTINCT FROM v_tenant_id)
    );
END;
$function$;

-- ── get_entitlements — 108:32; no device token, so the KEY's app mode alone decides (D7) ──
CREATE OR REPLACE FUNCTION public.get_entitlements(p_app_user_id text, p_api_key text)
 RETURNS TABLE(app_user_id text, provider text, product_id text, canonical_state text, expires_at bigint, in_grace_until bigint, will_renew boolean, is_sandbox boolean, subscription_id text, latest_event_ts bigint)
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE v_tenant_id UUID;
BEGIN
  v_tenant_id := resolve_tenant(p_api_key);   -- raises on an invalid/inactive key
  IF auth.role() IS DISTINCT FROM 'service_role' AND _identity_mode(v_tenant_id) = 'enforce' THEN  -- 240
    RETURN;   -- no rows: what a user with no entitlements gets
  END IF;

  RETURN QUERY
  SELECT
    er.app_user_id,
    er.provider,
    er.product_id,
    er.canonical_state,
    (EXTRACT(EPOCH FROM er.expires_at)     * 1000)::BIGINT,
    (EXTRACT(EPOCH FROM er.in_grace_until) * 1000)::BIGINT,
    COALESCE(er.will_renew, true),
    COALESCE(er.is_sandbox, false),
    -- The DTO calls it subscription_id; the table stores the provider's stable transaction id,
    -- which is the same identity under a different name.
    er.stable_txn_id,
    COALESCE((EXTRACT(EPOCH FROM er.latest_event_ts) * 1000)::BIGINT, 0)
  FROM entitlement_records er
  WHERE er.app_user_id = p_app_user_id
    AND er.tenant_id IS NOT DISTINCT FROM v_tenant_id
  -- Newest first: the SDK takes firstOrNull(), so ordering decides which record wins when a user
  -- holds several (an upgrade mid-period leaves the superseded row in place).
  ORDER BY er.latest_event_ts DESC NULLS LAST, er.updated_at DESC;
END;
$function$;
