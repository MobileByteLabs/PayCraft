-- Assertions for migration 241 (audit fixes for 239/240, paycraft-device-identity-hardening AUDIT F-1-01..03).
--   docker exec -i supabase_db_PayCraft psql -U postgres -d postgres -v ON_ERROR_STOP=1 < supabase/tests/241_identity_gate_audit_fixes_test.sql
-- RED before 241: an unverified device with NO subject skips the balance gate (NULL instead of 42501 under enforce,
-- no would-refuse row under warn), the gate-reaching reads are STABLE (PostgREST runs them read-only, so warn rows are
-- lost), and the sdk_version trigger has no pinned search_path.
BEGIN;
DO $$
DECLARE
  t UUID; k TEXT; n INT; caught BOOLEAN; r TEXT;
  tn CONSTANT TEXT := 'dev-token-241-nosubject-nnnnnnnnn';   -- unverified, no subject
BEGIN
  INSERT INTO tenants (name, owner_email, api_key_test, api_key_live, webhook_secret_test, webhook_secret_live)
  VALUES ('fix-241','c241@test.local','pk_test_'||gen_random_uuid(),'pk_live_'||gen_random_uuid(),'w','w')
  RETURNING id, api_key_live INTO t, k;
  INSERT INTO registered_devices (email, device_token, platform, mode, is_active, tenant_id, subject_id, identity_verified)
  VALUES ('nosub@x.test', tn, 'web', 'live', true, t, NULL, false);

  -- F-1-02: warn → the no-subject device is answered as before (0) and leaves a 'balance' would-refuse row.
  UPDATE tenants SET identity_enforcement = 'warn' WHERE id = t;
  IF entitlement_balance_get(tn, k, 'coins') IS DISTINCT FROM 0 THEN RAISE EXCEPTION 'FAIL warn no-subject balance changed'; END IF;
  SELECT count(*) INTO n FROM tenant_audit_log WHERE tenant_id = t AND action = 'identity.would_refuse' AND after_jsonb->>'surface' = 'balance';
  IF n <> 1 THEN RAISE EXCEPTION 'FAIL warn no-subject device left % balance rows (want 1)', n; END IF;
  -- off → no row, answered as before
  UPDATE tenants SET identity_enforcement = 'off' WHERE id = t;
  IF entitlement_subject_of_verified_token(tn, t) IS NOT NULL THEN RAISE EXCEPTION 'FAIL off no-subject resolver'; END IF;
  -- enforce → 42501, like a device with a subject
  UPDATE tenants SET identity_enforcement = 'enforce' WHERE id = t;
  caught := false;
  BEGIN PERFORM entitlement_balance_get(tn, k, 'coins'); EXCEPTION WHEN insufficient_privilege THEN caught := true; END;
  IF NOT caught THEN RAISE EXCEPTION 'FAIL enforce no-subject balance did not raise 42501'; END IF;
  -- unknown token still returns NULL (not a device at all) under enforce
  IF entitlement_subject_of_verified_token('dev-token-241-nobody-00000000000', t) IS NOT NULL THEN RAISE EXCEPTION 'FAIL unknown token resolver'; END IF;

  -- F-1-01: the gate-reaching reads are VOLATILE, so PostgREST runs them read-write and warn rows survive.
  SELECT string_agg(p.proname, ',' ORDER BY p.proname) INTO r FROM pg_proc p JOIN pg_namespace ns ON ns.oid = p.pronamespace
   WHERE ns.nspname = 'public' AND p.provolatile <> 'v'
     AND ((p.proname = 'entitlement_owns') OR (p.proname = 'entitlement_subject_of_verified_token')
          OR (p.proname = 'entitlement_balance_get' AND pg_get_function_identity_arguments(p.oid) = 'p_server_token text, p_api_key text, p_sku text'));
  IF r IS NOT NULL THEN RAISE EXCEPTION 'FAIL still not VOLATILE: %', r; END IF;

  -- F-1-03: the sdk_version trigger function pins its search_path.
  IF NOT EXISTS (SELECT 1 FROM pg_proc WHERE proname = '_registered_devices_sdk_version' AND 'search_path=public' = ANY (proconfig)) THEN
    RAISE EXCEPTION 'FAIL _registered_devices_sdk_version has no search_path';
  END IF;

  -- grants of the touched RPCs unchanged (anon may still call them)
  IF NOT has_function_privilege('anon', 'public.entitlement_owns(text,text,text)', 'execute') THEN RAISE EXCEPTION 'FAIL anon lost entitlement_owns'; END IF;
  IF NOT has_function_privilege('anon', 'public.entitlement_balance_get(text,text,text)', 'execute') THEN RAISE EXCEPTION 'FAIL anon lost entitlement_balance_get'; END IF;

  RAISE NOTICE 'ok 241: no-subject device gated (warn row / enforce 42501), gate-reaching reads VOLATILE, trigger search_path pinned, grants kept';
END $$;
ROLLBACK;
