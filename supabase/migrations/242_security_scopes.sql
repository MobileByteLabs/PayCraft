-- 242 — Settings ▸ Security (paycraft-device-identity-hardening 05).
--   · tenant_api_keys_scopes_known gains security:read / security:write (237's array copied whole).
--   · tenant_identity_enforcement_status(p_tenant_id): the ONE read behind the dashboard card, /v1/security,
--     MCP and /v1/readiness. Members read (viewer included, can_edit=false); service_role reads (138's reasoning:
--     the machine path must reach the human path's answer). Writes stay on 239's tenant_identity_enforcement_save.
-- would-refuse rows (239) carry resource 'registered_devices:id=<uuid>;surface=<surface>' — one per device and
-- surface per UTC day — so counts group by after_jsonb->>'surface', never by resource.
-- Idempotent.

DO $$ BEGIN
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
      'subscribers:write',
      -- added by 242
      'security:read', 'security:write'
    ]::TEXT[]
  );
END $$;

CREATE OR REPLACE FUNCTION public.tenant_identity_enforcement_status(p_tenant_id UUID)
RETURNS JSONB LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public AS $$
DECLARE v_role TEXT; v_mode TEXT; v_after TIMESTAMPTZ; v_service BOOLEAN := auth.role() IS NOT DISTINCT FROM 'service_role';
BEGIN
  SELECT role INTO v_role FROM tenant_admins WHERE tenant_id = p_tenant_id AND user_id = auth.uid();
  IF NOT v_service AND v_role IS NULL THEN
    RAISE EXCEPTION 'forbidden' USING ERRCODE = '42501';
  END IF;
  SELECT identity_enforcement, enforce_after INTO v_mode, v_after FROM tenants WHERE id = p_tenant_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'unknown_tenant' USING ERRCODE = '22023'; END IF;
  RETURN jsonb_build_object(
    'mode', v_mode,
    'enforce_after', v_after,
    -- same rule as 239's _identity_mode (service_role-only, so inlined here for the member path)
    'effective_mode', CASE WHEN v_mode = 'warn' AND v_after <= now() THEN 'enforce' ELSE v_mode END,
    'can_edit', v_service OR COALESCE(v_role IN ('owner', 'admin'), false),
    'would_refuse_7d', (SELECT count(*) FROM tenant_audit_log
                         WHERE tenant_id = p_tenant_id AND action = 'identity.would_refuse'
                           AND ts >= now() - interval '7 days'),
    'would_refuse', COALESCE((
      SELECT jsonb_agg(jsonb_build_object('surface', surface, 'd7', d7, 'd30', d30) ORDER BY d30 DESC, surface)
        FROM (SELECT COALESCE(after_jsonb->>'surface', substring(resource from ';surface=(.*)$'), resource) AS surface,
                     count(*) FILTER (WHERE ts >= now() - interval '7 days') AS d7,
                     count(*) AS d30
                FROM tenant_audit_log
               WHERE tenant_id = p_tenant_id AND action = 'identity.would_refuse'
                 AND ts >= now() - interval '30 days'
               GROUP BY 1) s), '[]'::jsonb),
    'installs', COALESCE((
      SELECT jsonb_agg(jsonb_build_object('sdk_version', v, 'verified', vf, 'unverified', uv)
                       ORDER BY v DESC NULLS LAST)
        FROM (SELECT sdk_version AS v,
                     count(*) FILTER (WHERE identity_verified) AS vf,
                     count(*) FILTER (WHERE NOT identity_verified) AS uv
                FROM registered_devices
               WHERE tenant_id = p_tenant_id AND is_active
               GROUP BY sdk_version) d), '[]'::jsonb)
  );
END $$;
REVOKE ALL ON FUNCTION public.tenant_identity_enforcement_status(UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.tenant_identity_enforcement_status(UUID) TO authenticated, service_role;
