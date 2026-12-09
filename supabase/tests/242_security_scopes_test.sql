-- Assertions for migration 242 (security:read / security:write scopes + tenant_identity_enforcement_status).
--   docker exec -i supabase_db_PayCraft psql -U postgres -d postgres -v ON_ERROR_STOP=1 < supabase/tests/242_security_scopes_test.sql
-- RED before 242 (security scopes rejected / function does not exist); GREEN after.
BEGIN;
DO $$
DECLARE
  t   UUID; r JSONB; n INT;
  vwr UUID := gen_random_uuid();
  nob UUID := gen_random_uuid();
  d1  UUID; d2 UUID; d3 UUID;
BEGIN
  INSERT INTO tenants (name, owner_email, api_key_test, api_key_live, webhook_secret_test, webhook_secret_live)
  VALUES ('sec-242','c242@test.local','pk_test_'||gen_random_uuid(),'pk_live_'||gen_random_uuid(),'w','w') RETURNING id INTO t;
  INSERT INTO auth.users (id, email) VALUES (vwr, 'v242@test.local'), (nob, 'n242@test.local');
  INSERT INTO tenant_admins (tenant_id, user_id, role) VALUES (t, vwr, 'viewer');

  -- 1. The scope constraint accepts the two new scopes and still refuses an unknown one.
  INSERT INTO tenant_api_keys (tenant_id, name, key_hash, key_prefix, scopes)
  VALUES (t, 'sec', encode(digest('pcsk_242_test', 'sha256'), 'hex'), 'pcsk_242', ARRAY['security:read','security:write']);
  BEGIN
    INSERT INTO tenant_api_keys (tenant_id, name, key_hash, key_prefix, scopes)
    VALUES (t, 'bad', encode(digest('pcsk_242_bad', 'sha256'), 'hex'), 'pcsk_bad', ARRAY['security:admin']);
    RAISE EXCEPTION 'FAIL: security:admin accepted';
  EXCEPTION WHEN check_violation THEN NULL;
  END;

  -- 2. Data: three would-refuse rows on two surfaces (two devices on is_premium inside 7 days, one
  --    get_active_devices 10 days old) and installs on 3.1.0 (verified) and an older SDK (NULL, unverified).
  INSERT INTO registered_devices (email, device_token, platform, mode, is_active, tenant_id, identity_verified, sdk_version)
  VALUES ('a242@x.test', 'dev-token-242-a-aaaaaaaaaaaaaaaa', 'web', 'live', true, t, true, '3.1.0') RETURNING id INTO d1;
  INSERT INTO registered_devices (email, device_token, platform, mode, is_active, tenant_id, identity_verified, sdk_version)
  VALUES ('b242@x.test', 'dev-token-242-b-bbbbbbbbbbbbbbbb', 'web', 'live', true, t, false, NULL) RETURNING id INTO d2;
  INSERT INTO registered_devices (email, device_token, platform, mode, is_active, tenant_id, identity_verified, sdk_version)
  VALUES ('c242@x.test', 'dev-token-242-c-cccccccccccccccc', 'web', 'live', true, t, false, NULL) RETURNING id INTO d3;
  INSERT INTO tenant_audit_log (tenant_id, actor_type, action, resource, after_jsonb, ts) VALUES
    (t, 'system', 'identity.would_refuse', 'registered_devices:id='||d2||';surface=is_premium',
       jsonb_build_object('device_id', d2, 'surface', 'is_premium', 'sdk_version', NULL), now() - interval '1 day'),
    (t, 'system', 'identity.would_refuse', 'registered_devices:id='||d3||';surface=is_premium',
       jsonb_build_object('device_id', d3, 'surface', 'is_premium', 'sdk_version', NULL), now() - interval '2 days'),
    (t, 'system', 'identity.would_refuse', 'registered_devices:id='||d2||';surface=get_active_devices',
       jsonb_build_object('device_id', d2, 'surface', 'get_active_devices', 'sdk_version', NULL), now() - interval '10 days');

  -- 3. Gate: a non-member is refused (42501 forbidden).
  PERFORM set_config('request.jwt.claims', json_build_object('sub', nob, 'role', 'authenticated')::text, true);
  BEGIN PERFORM tenant_identity_enforcement_status(t); RAISE EXCEPTION 'FAIL non-member read the status';
  EXCEPTION WHEN insufficient_privilege THEN IF SQLERRM <> 'forbidden' THEN RAISE; END IF; END;

  -- 4. A viewer reads, but cannot edit.
  PERFORM set_config('request.jwt.claims', json_build_object('sub', vwr, 'role', 'authenticated')::text, true);
  r := tenant_identity_enforcement_status(t);
  IF (r->>'can_edit')::boolean IS DISTINCT FROM false THEN RAISE EXCEPTION 'FAIL viewer can_edit %', r->'can_edit'; END IF;
  IF r->>'mode' <> 'warn' OR r->>'effective_mode' <> 'warn' THEN RAISE EXCEPTION 'FAIL default mode %', r; END IF;

  -- 5. service_role reads and can edit.
  PERFORM set_config('request.jwt.claims', json_build_object('role', 'service_role')::text, true);
  r := tenant_identity_enforcement_status(t);
  IF (r->>'can_edit')::boolean IS DISTINCT FROM true THEN RAISE EXCEPTION 'FAIL service_role can_edit %', r->'can_edit'; END IF;

  -- 6. Counts: 7-day total, grouped per SURFACE (not per device resource), the 10-day row only in d30.
  IF (r->>'would_refuse_7d')::int <> 2 THEN RAISE EXCEPTION 'FAIL would_refuse_7d %', r->'would_refuse_7d'; END IF;
  IF jsonb_array_length(r->'would_refuse') <> 2 THEN RAISE EXCEPTION 'FAIL would_refuse rows %', r->'would_refuse'; END IF;
  IF NOT (r->'would_refuse') @> '[{"surface":"is_premium","d7":2,"d30":2}]'::jsonb THEN
    RAISE EXCEPTION 'FAIL is_premium row %', r->'would_refuse'; END IF;
  IF NOT (r->'would_refuse') @> '[{"surface":"get_active_devices","d7":0,"d30":1}]'::jsonb THEN
    RAISE EXCEPTION 'FAIL get_active_devices row %', r->'would_refuse'; END IF;
  IF r->'would_refuse'->0->>'surface' <> 'is_premium' THEN RAISE EXCEPTION 'FAIL order by d30 desc %', r->'would_refuse'; END IF;

  -- 7. Installs by sdk_version, verified / unverified.
  IF NOT (r->'installs') @> '[{"sdk_version":"3.1.0","verified":1,"unverified":0}]'::jsonb THEN
    RAISE EXCEPTION 'FAIL installs 3.1.0 %', r->'installs'; END IF;
  IF NOT (r->'installs') @> '[{"sdk_version":null,"verified":0,"unverified":2}]'::jsonb THEN
    RAISE EXCEPTION 'FAIL installs older SDK %', r->'installs'; END IF;

  -- 8. warn + a past enforce_after reads as effective enforce.
  UPDATE tenants SET enforce_after = now() - interval '1 minute' WHERE id = t;
  r := tenant_identity_enforcement_status(t);
  IF r->>'mode' <> 'warn' OR r->>'effective_mode' <> 'enforce' THEN RAISE EXCEPTION 'FAIL effective_mode %', r; END IF;

  -- 9. anon cannot call it.
  IF has_function_privilege('anon', 'public.tenant_identity_enforcement_status(uuid)', 'execute') THEN
    RAISE EXCEPTION 'FAIL anon can read the status';
  END IF;
  -- 10. A row written by the REAL gate (239's _identity_gate, not a hand-made fixture) groups under its short surface
  --     name, never under the device-bearing resource string (audit F-5-02).
  UPDATE tenants SET enforce_after = NULL, identity_enforcement = 'warn' WHERE id = t;
  INSERT INTO registered_devices (email, device_token, platform, mode, is_active, tenant_id, identity_verified)
  VALUES ('gate242@x.test', 'dev-token-242-gate-made-00000000', 'web', 'live', true, t, false);
  IF NOT _identity_gate(t, 'dev-token-242-gate-made-00000000', 'gate_made') THEN RAISE EXCEPTION 'FAIL warn gate refused'; END IF;
  r := tenant_identity_enforcement_status(t);
  IF NOT (r->'would_refuse') @> '[{"surface":"gate_made","d7":1,"d30":1}]'::jsonb THEN
    RAISE EXCEPTION 'FAIL real gate row not grouped by short surface %', r->'would_refuse'; END IF;
  IF EXISTS (SELECT 1 FROM jsonb_array_elements(r->'would_refuse') e WHERE e->>'surface' LIKE 'registered_devices:%') THEN
    RAISE EXCEPTION 'FAIL a surface key carries the device resource %', r->'would_refuse'; END IF;
  PERFORM set_config('request.jwt.claims', '', true);

  RAISE NOTICE 'ok 242: security scopes, status gate (stranger 42501, viewer read-only, service_role), per-surface counts, installs by sdk, effective mode';
END $$;
ROLLBACK;
