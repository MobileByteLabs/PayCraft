-- 239 — a per-app switch decides what an UNVERIFIED device may still do: identity_enforcement (off | warn | enforce).
--
-- WHY
-- `register_device(p_email)` is open to anyone holding an app's publishable key, so a device can claim any email.
-- Such a device is `identity_verified = false`, yet premium, device management, billing details and the balance
-- RPCs still answer it as that person (the gaps 162 deliberately left open until an SDK could send identity proof).
-- Closing them server-only would break every installed app, so each app gets a switch:
--   off      — today's behaviour, nothing recorded
--   warn     — today's behaviour, and one `identity.would_refuse` row per device + surface per UTC day in
--              tenant_audit_log, so the owner can see what enforcing would refuse          (DEFAULT, GOAL D4)
--   enforce  — an unverified device gets each surface's own "nothing for you" answer      (GOAL D7)
-- `enforce_after` is valid only with `warn`: warn now, enforce from that date (`_identity_mode` resolves it).
--
-- WHAT THIS MIGRATION ADDS
--   tenants.identity_enforcement + enforce_after (+ CHECK) · registered_devices.sdk_version, filled from the
--   `x-paycraft-sdk` request header by a row trigger (covers register_device inserts and check_premium updates
--   without re-creating register_device — 236's hard reuse gate stays untouched, D9) · the daily dedupe index ·
--   _identity_mode / _identity_gate (service_role only; 240 calls the gate from every device-token RPC) ·
--   tenant_identity_enforcement_save (owner/admin or service_role). Its error strings are a contract the
--   dashboard mirrors (dashboard/lib/identity-enforcement.ts):
--     forbidden (42501) · unknown_mode (22023) · enforce_after_requires_warn (22023) · unknown_tenant (22023)
--
-- Idempotent throughout.

-- ── 1. columns, CHECK, dedupe index, sdk_version trigger ──────────────────────────────────────────
ALTER TABLE public.tenants
  ADD COLUMN IF NOT EXISTS identity_enforcement TEXT NOT NULL DEFAULT 'warn',
  ADD COLUMN IF NOT EXISTS enforce_after TIMESTAMPTZ;
ALTER TABLE public.tenants DROP CONSTRAINT IF EXISTS tenants_identity_enforcement_check;
ALTER TABLE public.tenants ADD CONSTRAINT tenants_identity_enforcement_check CHECK (
  identity_enforcement IN ('off','warn','enforce') AND (enforce_after IS NULL OR identity_enforcement = 'warn'));

COMMENT ON COLUMN public.tenants.identity_enforcement IS
  'What an unverified device (registered_devices.identity_verified = false) may do: off = as before; warn = as before '
  'plus a daily identity.would_refuse audit row per device and surface; enforce = refused (239/240). Default warn.';
COMMENT ON COLUMN public.tenants.enforce_after IS
  'With identity_enforcement = warn: the moment warn becomes enforce. NULL = no scheduled enforcement.';

ALTER TABLE public.registered_devices ADD COLUMN IF NOT EXISTS sdk_version TEXT;
COMMENT ON COLUMN public.registered_devices.sdk_version IS
  'PayCraft SDK version last reported by this device (x-paycraft-sdk header, SDK >= 3.1.0). NULL = older SDK / unknown.';

CREATE UNIQUE INDEX IF NOT EXISTS tenant_audit_log_would_refuse_daily ON public.tenant_audit_log
  (tenant_id, resource, ((ts AT TIME ZONE 'UTC')::date)) WHERE action = 'identity.would_refuse';

CREATE OR REPLACE FUNCTION public._registered_devices_sdk_version() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE v TEXT;
BEGIN
  BEGIN v := left(NULLIF(btrim(NULLIF(current_setting('request.headers', true), '')::json->>'x-paycraft-sdk'), ''), 32);
  EXCEPTION WHEN others THEN v := NULL; END;   -- absent/malformed headers: keep the stored value
  IF v IS NOT NULL THEN NEW.sdk_version := v; END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS registered_devices_sdk_version ON public.registered_devices;
CREATE TRIGGER registered_devices_sdk_version BEFORE INSERT OR UPDATE ON public.registered_devices
  FOR EACH ROW EXECUTE FUNCTION public._registered_devices_sdk_version();

-- ── 2. the mode and the gate ────────────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public._identity_mode(p_tenant UUID) RETURNS TEXT
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT CASE WHEN t.identity_enforcement = 'warn' AND t.enforce_after <= now() THEN 'enforce'
              ELSE t.identity_enforcement END
    FROM tenants t WHERE t.id = p_tenant;      -- no tenant (self-hosted) → NULL → treated as off
$$;

CREATE OR REPLACE FUNCTION public._identity_gate(p_tenant UUID, p_token TEXT, p_surface TEXT) RETURNS BOOLEAN
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE v_mode TEXT := _identity_mode(p_tenant); v_dev UUID; v_ok BOOLEAN; v_sdk TEXT;
BEGIN
  IF v_mode IS NULL OR v_mode = 'off' THEN RETURN true; END IF;
  SELECT id, identity_verified, sdk_version INTO v_dev, v_ok, v_sdk FROM registered_devices
   WHERE device_token = p_token AND tenant_id IS NOT DISTINCT FROM p_tenant LIMIT 1;
  IF v_dev IS NULL OR v_ok THEN RETURN true; END IF;   -- unknown token: the caller's own early return owns it
  IF v_mode = 'enforce' THEN RETURN false; END IF;
  BEGIN
    INSERT INTO tenant_audit_log (tenant_id, actor_type, action, resource, after_jsonb)
    VALUES (p_tenant, 'system', 'identity.would_refuse', 'registered_devices:id=' || v_dev || ';surface=' || p_surface,
            jsonb_build_object('device_id', v_dev, 'surface', p_surface, 'sdk_version', v_sdk))
    ON CONFLICT (tenant_id, resource, ((ts AT TIME ZONE 'UTC')::date)) WHERE action = 'identity.would_refuse' DO NOTHING;
  EXCEPTION WHEN read_only_sql_transaction THEN NULL;  -- ponytail: STABLE RPCs over PostgREST run read-only and skip the warn row; make them VOLATILE if that count matters
  END;
  RETURN true;
END $$;

REVOKE ALL ON FUNCTION public._identity_mode(UUID), public._identity_gate(UUID, TEXT, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public._identity_mode(UUID), public._identity_gate(UUID, TEXT, TEXT) TO service_role;

-- ── 3. the owner's switch ───────────────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.tenant_identity_enforcement_save(
  p_tenant_id UUID, p_mode TEXT, p_enforce_after TIMESTAMPTZ DEFAULT NULL)
RETURNS JSONB LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  IF auth.role() IS DISTINCT FROM 'service_role' AND NOT EXISTS (SELECT 1 FROM tenant_admins
       WHERE tenant_id = p_tenant_id AND user_id = auth.uid() AND role IN ('owner','admin')) THEN
    RAISE EXCEPTION 'forbidden' USING ERRCODE = '42501';
  END IF;
  IF p_mode IS NULL OR p_mode NOT IN ('off','warn','enforce') THEN RAISE EXCEPTION 'unknown_mode' USING ERRCODE = '22023'; END IF;
  IF p_enforce_after IS NOT NULL AND p_mode <> 'warn' THEN RAISE EXCEPTION 'enforce_after_requires_warn' USING ERRCODE = '22023'; END IF;
  UPDATE tenants SET identity_enforcement = p_mode, enforce_after = p_enforce_after WHERE id = p_tenant_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'unknown_tenant' USING ERRCODE = '22023'; END IF;
  RETURN jsonb_build_object('mode', p_mode, 'enforce_after', p_enforce_after);
END $$;
REVOKE ALL ON FUNCTION public.tenant_identity_enforcement_save(UUID, TEXT, TIMESTAMPTZ) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.tenant_identity_enforcement_save(UUID, TEXT, TIMESTAMPTZ) TO authenticated, service_role;
