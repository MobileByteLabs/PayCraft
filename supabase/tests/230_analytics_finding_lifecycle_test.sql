-- 230 — AI audit lifecycle: suggested → in_progress → implemented → verified | dismissed.
-- Run inside BEGIN … ROLLBACK after migrations 216 + 230.
DO $$
DECLARE
  t  UUID;
  t2 UUID;
  u  UUID := gen_random_uuid();
  o  UUID := gen_random_uuid();
  f1 UUID;
  f2 UUID;
  r  RECORD;
BEGIN
  INSERT INTO tenants (name, owner_email, api_key_test, api_key_live, webhook_secret_test, webhook_secret_live)
  VALUES ('t230', 'o230@x.test', 'pk_test_230a', 'pk_live_230a', 'whsec_t230a', 'whsec_l230a') RETURNING id INTO t;
  INSERT INTO tenants (name, owner_email, api_key_test, api_key_live, webhook_secret_test, webhook_secret_live)
  VALUES ('o230', 'p230@x.test', 'pk_test_230b', 'pk_live_230b', 'whsec_t230b', 'whsec_l230b') RETURNING id INTO t2;
  INSERT INTO auth.users (id, email) VALUES (u, 'a230@test.local'), (o, 'x230@test.local');
  INSERT INTO tenant_admins (tenant_id, user_id, role) VALUES (t2, o, 'owner');

  -- 1. a new finding is suggested; open / fixed are accepted as the old names
  f1 := analytics_finding_upsert(t, 'k1', 'high', 'Title', 's', '{}'::jsonb, 'p', 'command', '2026-11-23', '2026-11-29');
  SELECT status, status_changed_at IS NOT NULL AS stamped INTO r FROM analytics_findings WHERE id = f1;
  IF r.status <> 'suggested' OR NOT r.stamped THEN RAISE EXCEPTION 'FAIL 1: %', r; END IF;
  IF analytics_finding_status('open') <> 'suggested' OR analytics_finding_status('fixed') <> 'implemented' THEN
    RAISE EXCEPTION 'FAIL 1b: legacy names';
  END IF;
  RAISE NOTICE 'ok 1 - new findings are suggested; open/fixed map to suggested/implemented';

  -- 2. in progress keeps refreshing on a re-run; implemented does not
  PERFORM analytics_finding_resolve(t, f1, 'in_progress', NULL);
  PERFORM analytics_finding_upsert(t, 'k1', 'critical', 'Title 2', 's2', '{"n":2}'::jsonb, 'p', 'digest', '2026-11-23', '2026-11-29');
  SELECT status, severity, fixed_at INTO r FROM analytics_findings WHERE id = f1;
  IF r.status <> 'in_progress' OR r.severity <> 'critical' OR r.fixed_at IS NOT NULL THEN RAISE EXCEPTION 'FAIL 2: %', r; END IF;
  PERFORM analytics_finding_resolve(t, f1, 'fixed', 'shipped in 3.0.17');
  PERFORM analytics_finding_upsert(t, 'k1', 'low', 'Title 3', 's3', '{}'::jsonb, 'p', 'digest', '2026-11-23', '2026-11-29');
  SELECT status, severity, fixed_note, fixed_at IS NOT NULL AS stamped INTO r FROM analytics_findings WHERE id = f1;
  IF r.status <> 'implemented' OR r.severity <> 'critical' OR r.fixed_note <> 'shipped in 3.0.17' OR NOT r.stamped THEN
    RAISE EXCEPTION 'FAIL 2b: %', r;
  END IF;
  RAISE NOTICE 'ok 2 - in_progress refreshes on a re-run; implemented keeps its resolution';

  -- 3. verified keeps the earlier note when none is given; unknown statuses are refused
  PERFORM analytics_finding_resolve(t, f1, 'verified', NULL);
  SELECT status, fixed_note INTO r FROM analytics_findings WHERE id = f1;
  IF r.status <> 'verified' OR r.fixed_note <> 'shipped in 3.0.17' THEN RAISE EXCEPTION 'FAIL 3: %', r; END IF;
  BEGIN
    PERFORM analytics_finding_resolve(t, f1, 'done', 'x');
    RAISE EXCEPTION 'FAIL 3b: accepted status done';
  EXCEPTION WHEN SQLSTATE '22023' THEN NULL;
  END;
  RAISE NOTICE 'ok 3 - verified keeps the note; the status set is closed';

  -- 4. the dashboard control: only an admin of the finding's app, and a note to close it
  f2 := analytics_finding_upsert(t, 'k2', 'low', 'T', NULL, '{}'::jsonb, NULL, 'digest', '2026-11-23', '2026-11-29');
  PERFORM set_config('request.jwt.claims', json_build_object('sub', u, 'role', 'authenticated')::text, true);
  BEGIN
    PERFORM analytics_finding_set_status(f2, 'in_progress', NULL);
    RAISE EXCEPTION 'FAIL 4: a non-admin moved a finding';
  EXCEPTION WHEN SQLSTATE '42501' THEN NULL;
  END;
  INSERT INTO tenant_admins (tenant_id, user_id, role) VALUES (t, u, 'owner');
  IF analytics_finding_set_status(f2, 'in_progress', NULL) <> 'in_progress' THEN RAISE EXCEPTION 'FAIL 4b'; END IF;
  BEGIN
    PERFORM analytics_finding_set_status(f2, 'dismissed', '  ');
    RAISE EXCEPTION 'FAIL 4c: dismissed without a reason';
  EXCEPTION WHEN SQLSTATE '22023' THEN NULL;
  END;
  IF analytics_finding_set_status(f2, 'dismissed', 'one-off') <> 'dismissed' THEN RAISE EXCEPTION 'FAIL 4d'; END IF;
  -- another app's admin cannot reach it
  PERFORM set_config('request.jwt.claims', json_build_object('sub', o, 'role', 'authenticated')::text, true);
  BEGIN
    PERFORM analytics_finding_set_status(f2, 'suggested', NULL);
    RAISE EXCEPTION 'FAIL 4e: another app''s admin moved it';
  EXCEPTION WHEN SQLSTATE '42501' THEN NULL;
  END;
  RAISE NOTICE 'ok 4 - admins move their own findings; closing needs a note';
END $$;
