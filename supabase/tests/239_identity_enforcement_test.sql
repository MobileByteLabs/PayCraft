-- Assertions for migration 239 (per-app identity_enforcement switch + _identity_gate + would-refuse log + sdk_version).
--   docker exec -i supabase_db_PayCraft psql -U postgres -d postgres -v ON_ERROR_STOP=1 < supabase/tests/239_identity_enforcement_test.sql
-- RED before 239 (column "identity_enforcement" does not exist); GREEN after.
BEGIN;
DO $$
DECLARE
  t   UUID; m TEXT; n INT; r JSONB;
  own UUID := gen_random_uuid();
  adm UUID := gen_random_uuid();
  vwr UUID := gen_random_uuid();
  nob UUID := gen_random_uuid();
  tu  CONSTANT TEXT := 'dev-token-239-unverified-aaaaaaaa';
  tv  CONSTANT TEXT := 'dev-token-239-verified-vvvvvvvvvv';
BEGIN
  INSERT INTO tenants (name, owner_email, api_key_test, api_key_live, webhook_secret_test, webhook_secret_live)
  VALUES ('ident-239','c239@test.local','pk_test_'||gen_random_uuid(),'pk_live_'||gen_random_uuid(),'w','w') RETURNING id INTO t;
  INSERT INTO registered_devices (email, device_token, platform, mode, is_active, tenant_id, identity_verified)
  VALUES ('u239@x.test', tu, 'web', 'live', true, t, false), ('v239@x.test', tv, 'web', 'live', true, t, true);
  INSERT INTO auth.users (id, email) VALUES (own, 'o239@test.local'), (adm, 'a239@test.local'), (vwr, 'v239@test.local'), (nob, 'n239@test.local');
  INSERT INTO tenant_admins (tenant_id, user_id, role) VALUES (t, own, 'owner'), (t, adm, 'admin'), (t, vwr, 'viewer');

  -- 1. Every app defaults to warn.
  IF (SELECT identity_enforcement FROM tenants WHERE id = t) <> 'warn' THEN RAISE EXCEPTION 'FAIL default is not warn'; END IF;

  -- 2. Gate matrix: a verified device always passes; an unverified one is refused only under enforce.
  FOREACH m IN ARRAY ARRAY['off','warn','enforce'] LOOP
    UPDATE tenants SET identity_enforcement = m WHERE id = t;
    IF NOT _identity_gate(t, tv, 'matrix') THEN RAISE EXCEPTION 'FAIL % refused a verified device', m; END IF;
    IF _identity_gate(t, tu, 'matrix') IS DISTINCT FROM (m <> 'enforce') THEN RAISE EXCEPTION 'FAIL % unverified cell', m; END IF;
  END LOOP;
  -- unknown token passes (the caller's own unknown-token return owns that case)
  IF NOT _identity_gate(t, 'dev-token-239-nobody-000000000000', 'matrix') THEN RAISE EXCEPTION 'FAIL unknown token refused'; END IF;

  -- 3. off writes no would-refuse row; enforce writes none either (it refuses instead).
  SELECT count(*) INTO n FROM tenant_audit_log WHERE tenant_id = t AND action = 'identity.would_refuse' AND after_jsonb->>'surface' = 'matrix';
  IF n <> 1 THEN RAISE EXCEPTION 'FAIL only warn should log in the matrix, got % rows', n; END IF;
  UPDATE tenants SET identity_enforcement = 'off' WHERE id = t;
  PERFORM _identity_gate(t, tu, 'off-surface');
  SELECT count(*) INTO n FROM tenant_audit_log WHERE tenant_id = t AND after_jsonb->>'surface' = 'off-surface';
  IF n <> 0 THEN RAISE EXCEPTION 'FAIL off wrote a would-refuse row'; END IF;

  -- 4. Warn dedupe: two calls on the same day for the same device + surface → one row.
  UPDATE tenants SET identity_enforcement = 'warn' WHERE id = t;
  PERFORM _identity_gate(t, tu, 'dedupe'); PERFORM _identity_gate(t, tu, 'dedupe');
  SELECT count(*) INTO n FROM tenant_audit_log
   WHERE tenant_id = t AND action = 'identity.would_refuse' AND actor_type = 'system' AND after_jsonb->>'surface' = 'dedupe';
  IF n <> 1 THEN RAISE EXCEPTION 'FAIL warn dedupe wrote % rows for 2 calls', n; END IF;
  -- a verified device never logs
  PERFORM _identity_gate(t, tv, 'verified-surface');
  SELECT count(*) INTO n FROM tenant_audit_log WHERE tenant_id = t AND after_jsonb->>'surface' = 'verified-surface';
  IF n <> 0 THEN RAISE EXCEPTION 'FAIL a verified device logged a would-refuse row'; END IF;

  -- 5. enforce_after in the past turns warn into enforce.
  UPDATE tenants SET enforce_after = now() - interval '1 minute' WHERE id = t;
  IF _identity_gate(t, tu, 'after') THEN RAISE EXCEPTION 'FAIL enforce_after in the past did not enforce'; END IF;
  IF _identity_mode(t) <> 'enforce' THEN RAISE EXCEPTION 'FAIL _identity_mode with past enforce_after'; END IF;
  UPDATE tenants SET enforce_after = now() + interval '1 day' WHERE id = t;
  IF _identity_mode(t) <> 'warn' THEN RAISE EXCEPTION 'FAIL _identity_mode with future enforce_after'; END IF;
  UPDATE tenants SET enforce_after = NULL WHERE id = t;
  BEGIN
    UPDATE tenants SET identity_enforcement = 'enforce', enforce_after = now() WHERE id = t;
    RAISE EXCEPTION 'FAIL enforce_after accepted outside warn';
  EXCEPTION WHEN check_violation THEN NULL;
  END;

  -- 6. sdk_version comes from the x-paycraft-sdk request header; absent / malformed headers keep it.
  PERFORM set_config('request.headers', '{"x-paycraft-sdk":"3.1.0"}', true);
  UPDATE registered_devices SET last_seen_at = now() WHERE device_token = tu;
  IF (SELECT sdk_version FROM registered_devices WHERE device_token = tu) IS DISTINCT FROM '3.1.0' THEN RAISE EXCEPTION 'FAIL sdk_version'; END IF;
  PERFORM set_config('request.headers', '{}', true);
  UPDATE registered_devices SET last_seen_at = now() WHERE device_token = tu;
  IF (SELECT sdk_version FROM registered_devices WHERE device_token = tu) IS DISTINCT FROM '3.1.0' THEN RAISE EXCEPTION 'FAIL sdk_version lost on a header-less update'; END IF;
  PERFORM set_config('request.headers', 'not-json', true);
  UPDATE registered_devices SET last_seen_at = now() WHERE device_token = tu;   -- must not raise
  IF (SELECT sdk_version FROM registered_devices WHERE device_token = tu) IS DISTINCT FROM '3.1.0' THEN RAISE EXCEPTION 'FAIL sdk_version lost on malformed headers'; END IF;
  PERFORM set_config('request.headers', '', true);

  -- 7. tenant_identity_enforcement_save: owner/admin/service_role yes; viewer and strangers 42501; bad input 22023.
  PERFORM set_config('request.jwt.claims', json_build_object('sub', vwr, 'role', 'authenticated')::text, true);
  BEGIN PERFORM tenant_identity_enforcement_save(t, 'enforce', NULL); RAISE EXCEPTION 'FAIL viewer saved';
  EXCEPTION WHEN insufficient_privilege THEN IF SQLERRM <> 'forbidden' THEN RAISE; END IF; END;
  PERFORM set_config('request.jwt.claims', json_build_object('sub', nob, 'role', 'authenticated')::text, true);
  BEGIN PERFORM tenant_identity_enforcement_save(t, 'enforce', NULL); RAISE EXCEPTION 'FAIL stranger saved';
  EXCEPTION WHEN insufficient_privilege THEN IF SQLERRM <> 'forbidden' THEN RAISE; END IF; END;
  PERFORM set_config('request.jwt.claims', json_build_object('sub', own, 'role', 'authenticated')::text, true);
  r := tenant_identity_enforcement_save(t, 'off', NULL);
  IF r->>'mode' <> 'off' OR (SELECT identity_enforcement FROM tenants WHERE id = t) <> 'off' THEN RAISE EXCEPTION 'FAIL owner save %', r; END IF;
  PERFORM set_config('request.jwt.claims', json_build_object('sub', adm, 'role', 'authenticated')::text, true);
  PERFORM tenant_identity_enforcement_save(t, 'warn', now() + interval '30 days');
  IF (SELECT enforce_after FROM tenants WHERE id = t) IS NULL THEN RAISE EXCEPTION 'FAIL admin save of enforce_after'; END IF;
  BEGIN PERFORM tenant_identity_enforcement_save(t, 'strict', NULL); RAISE EXCEPTION 'FAIL unknown mode accepted';
  EXCEPTION WHEN invalid_parameter_value THEN IF SQLERRM <> 'unknown_mode' THEN RAISE; END IF; END;
  BEGIN PERFORM tenant_identity_enforcement_save(t, 'enforce', now()); RAISE EXCEPTION 'FAIL enforce_after with enforce accepted';
  EXCEPTION WHEN invalid_parameter_value THEN IF SQLERRM <> 'enforce_after_requires_warn' THEN RAISE; END IF; END;
  PERFORM set_config('request.jwt.claims', json_build_object('role', 'service_role')::text, true);
  PERFORM tenant_identity_enforcement_save(t, 'warn', NULL);
  BEGIN PERFORM tenant_identity_enforcement_save(gen_random_uuid(), 'warn', NULL); RAISE EXCEPTION 'FAIL unknown tenant accepted';
  EXCEPTION WHEN invalid_parameter_value THEN IF SQLERRM <> 'unknown_tenant' THEN RAISE; END IF; END;
  PERFORM set_config('request.jwt.claims', '', true);

  -- 8. Internal functions are not callable by clients.
  SELECT count(*) INTO n FROM information_schema.routine_privileges
   WHERE routine_name IN ('_identity_gate', '_identity_mode') AND grantee IN ('anon', 'authenticated', 'PUBLIC');
  IF n <> 0 THEN RAISE EXCEPTION 'FAIL _identity_gate/_identity_mode granted to a client role'; END IF;
  IF has_function_privilege('anon', 'public.tenant_identity_enforcement_save(uuid,text,timestamptz)', 'execute') THEN
    RAISE EXCEPTION 'FAIL anon can save the enforcement mode';
  END IF;

  -- 9. Read-only transactions (PostgREST runs STABLE RPCs read-only): warn still answers true, no error.
  UPDATE tenants SET identity_enforcement = 'warn', enforce_after = NULL WHERE id = t;
  PERFORM set_config('transaction_read_only', 'on', true);
  IF NOT _identity_gate(t, tu, 'ro') THEN RAISE EXCEPTION 'FAIL read-only warn refused'; END IF;

  RAISE NOTICE 'ok 239: default warn, gate matrix, warn dedupe, enforce_after, sdk_version header, save admin gate + codes, grants, read-only safe';
END $$;
ROLLBACK;
