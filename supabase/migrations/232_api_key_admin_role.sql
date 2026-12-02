-- 232 — only an app's owner or admin may create or revoke its API keys.
--
-- tenant_api_key_create (136) and the app-key branch of tenant_api_key_revoke (137, kept by 175) checked only that
-- the caller had ANY row in tenant_admins for the app — and tenant_admins also holds 'viewer'. So a read-only
-- teammate could mint a pcsk_ key with any scope (products:sync, providers:write, keys:rotate …) and use it to change
-- live prices, sync to the stores or rotate credentials — or revoke the keys the app's backend runs on. Every other
-- key function already required owner/admin (account_api_key_create, api_key_set_scopes, rotate_api_key).
--
-- Both functions are restated from their live definitions with only the role condition added. service_role is
-- unchanged (bootstrap and server-side callers).

CREATE OR REPLACE FUNCTION public.tenant_api_key_create(
  p_tenant_id  UUID,
  p_name       TEXT,
  p_scopes     TEXT[],
  p_expires_at TIMESTAMPTZ DEFAULT NULL
)
RETURNS TABLE (id UUID, api_key TEXT, key_prefix TEXT)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions
AS $$
DECLARE
  v_key    TEXT;
  v_prefix TEXT;
  v_id     UUID;
BEGIN
  IF auth.role() IS DISTINCT FROM 'service_role'
     AND NOT EXISTS (
       SELECT 1 FROM tenant_admins
        WHERE tenant_id = p_tenant_id AND user_id = auth.uid() AND role IN ('owner', 'admin')
     ) THEN RAISE EXCEPTION 'forbidden'; END IF;

  IF COALESCE(array_length(p_scopes, 1), 0) = 0 THEN
    RAISE EXCEPTION 'scopes_required';
  END IF;

  v_key    := 'pcsk_' || encode(gen_random_bytes(32), 'hex');
  v_prefix := left(v_key, 13) || '…';

  INSERT INTO tenant_api_keys (tenant_id, name, key_prefix, key_hash, scopes, created_by, expires_at)
  VALUES (p_tenant_id, p_name, v_prefix,
          encode(digest(v_key, 'sha256'), 'hex'),
          p_scopes, auth.uid(), p_expires_at)
  RETURNING tenant_api_keys.id INTO v_id;

  PERFORM audit_log_emit(p_tenant_id, auth.uid(),
                         CASE WHEN auth.uid() IS NULL THEN 'system' ELSE 'user' END,
                         'api_key.created',
                         'tenant_api_keys:id=' || v_id::TEXT, NULL,
                         jsonb_build_object('name', p_name, 'scopes', p_scopes, 'prefix', v_prefix));

  RETURN QUERY SELECT v_id, v_key, v_prefix;
END;
$$;
REVOKE ALL ON FUNCTION public.tenant_api_key_create(UUID, TEXT, TEXT[], TIMESTAMPTZ) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.tenant_api_key_create(UUID, TEXT, TEXT[], TIMESTAMPTZ) TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.tenant_api_key_revoke(p_id UUID)
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_row     tenant_api_keys%ROWTYPE;
  v_service BOOLEAN := auth.role() IS NOT DISTINCT FROM 'service_role';
  v_tenant  UUID;
BEGIN
  SELECT * INTO v_row FROM tenant_api_keys k WHERE k.id = p_id;
  IF v_row.id IS NULL THEN RAISE EXCEPTION 'unknown_key'; END IF;

  IF v_row.tenant_id IS NOT NULL THEN
    -- App key: an owner or admin of the app (or service_role).
    IF NOT v_service AND NOT EXISTS (
         SELECT 1 FROM tenant_admins
          WHERE tenant_id = v_row.tenant_id AND user_id = auth.uid() AND role IN ('owner', 'admin')
       ) THEN RAISE EXCEPTION 'forbidden'; END IF;

    UPDATE tenant_api_keys SET revoked_at = now() WHERE id = p_id AND revoked_at IS NULL;

    PERFORM audit_log_emit(v_row.tenant_id, auth.uid(),
                           CASE WHEN auth.uid() IS NULL THEN 'system' ELSE 'user' END,
                           'api_key.revoked',
                           'tenant_api_keys:id=' || p_id::TEXT, NULL, NULL);
    RETURN TRUE;
  END IF;

  -- Account key: owner only (175, unchanged).
  IF NOT v_service AND (auth.uid() IS NULL OR v_row.owner_user_id IS DISTINCT FROM auth.uid()) THEN
    RAISE EXCEPTION 'forbidden';
  END IF;

  UPDATE tenant_api_keys SET revoked_at = now() WHERE id = p_id AND revoked_at IS NULL;

  FOR v_tenant IN
    SELECT tenant_id FROM tenant_admins
     WHERE user_id = v_row.owner_user_id AND role IN ('owner','admin')
  LOOP
    PERFORM audit_log_emit(v_tenant, auth.uid(),
                           CASE WHEN auth.uid() IS NULL THEN 'system' ELSE 'user' END,
                           'api_key.revoked',
                           'tenant_api_keys:id=' || p_id::TEXT, NULL,
                           jsonb_build_object('account_scoped', true));
  END LOOP;
  RETURN TRUE;
END;
$$;
REVOKE ALL ON FUNCTION public.tenant_api_key_revoke(UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.tenant_api_key_revoke(UUID) TO authenticated, service_role;
