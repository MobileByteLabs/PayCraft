-- Assertions for migration 245 (on-demand "this week so far" insights alongside the weekly cron). Run:
--   docker exec -i supabase_db_PayCraft psql -U postgres -d postgres -v ON_ERROR_STOP=1 < supabase/tests/245_insights_on_demand_test.sql
-- RED before 245 (no on_demand column; reserve has no p_on_demand; the weekly + on-demand rows collide on the old
-- UNIQUE (tenant_id, week_start)); GREEN after. 2026-11-16 is a Monday (the ISO week_start reserve requires).
BEGIN;
DO $$
DECLARE
  t UUID; wk DATE := DATE '2026-11-16'; r JSONB; n INT;
BEGIN
  INSERT INTO tenants (name, owner_email, api_key_test, api_key_live, webhook_secret_test, webhook_secret_live, ai_insights_budget_usd)
    VALUES ('ins-245','i245@test.local','pk_test_'||gen_random_uuid(),'pk_live_'||gen_random_uuid(),'w','w', 1.00) RETURNING id INTO t;
  PERFORM set_config('request.jwt.claims', json_build_object('role','service_role')::text, true);

  -- Column default is false (the weekly kind).
  -- A weekly reservation and an on-demand reservation for the SAME (tenant, week) now coexist — the pre-245 UNIQUE
  -- would have refused the second.
  r := attempt_insights_reserve(t, wk, 'claude-sonnet-5-5', 0.05, now(), false);
  IF r->>'id' IS NULL THEN RAISE EXCEPTION 'FAIL: weekly reserve rejected: %', r; END IF;
  r := attempt_insights_reserve(t, wk, 'claude-sonnet-5-5', 0.05, now(), true);
  IF r->>'id' IS NULL THEN RAISE EXCEPTION 'FAIL: on-demand reserve rejected (collided with weekly?): %', r; END IF;
  SELECT count(*) INTO n FROM attempt_insights WHERE tenant_id = t AND week_start = wk;
  IF n <> 2 THEN RAISE EXCEPTION 'FAIL: expected 2 rows (weekly + on-demand), got %', n; END IF;
  IF (SELECT bool_and(on_demand = false) FROM attempt_insights WHERE tenant_id = t AND week_start = wk) THEN
    RAISE EXCEPTION 'FAIL: on_demand flag not stored'; END IF;

  -- A second run of the SAME kind dedupes (one weekly, one on-demand per week).
  r := attempt_insights_reserve(t, wk, 'claude-sonnet-5-5', 0.05, now(), true);
  IF r->>'reason' <> 'already_recorded' THEN RAISE EXCEPTION 'FAIL: expected already_recorded on 2nd on-demand, got %', r; END IF;
  r := attempt_insights_reserve(t, wk, 'claude-sonnet-5-5', 0.05, now(), false);
  IF r->>'reason' <> 'already_recorded' THEN RAISE EXCEPTION 'FAIL: expected already_recorded on 2nd weekly, got %', r; END IF;

  -- Dueness: seed a live attempt in the week, then prove an on-demand STORED row does NOT mark the week done,
  -- while a weekly STORED row does.
  INSERT INTO checkout_attempts (tenant_id, provider, mode, outcome, provider_session_id, occurred_at, state, email)
    VALUES (t, 'stripe', 'live', 'abandoned', 'cs_test_245', wk + 1, 'started', 'buyer245@test.local');

  -- Make both current rows 'stored' so the status<>'reserved' filter in due() sees them.
  UPDATE attempt_insights SET status = 'stored', summary = 'x' WHERE tenant_id = t AND week_start = wk;
  -- With only the WEEKLY row present → not due.
  SELECT count(*) INTO n FROM attempt_insights_due(wk, wk::timestamptz, (wk + 7)::timestamptz) WHERE tenant_id = t;
  IF n <> 0 THEN RAISE EXCEPTION 'FAIL: a stored weekly row should mark the week done, due returned %', n; END IF;

  -- Drop the weekly row, keep only the on-demand one → due AGAIN (an on-demand run never suppresses the cron).
  DELETE FROM attempt_insights WHERE tenant_id = t AND week_start = wk AND on_demand = false;
  SELECT count(*) INTO n FROM attempt_insights_due(wk, wk::timestamptz, (wk + 7)::timestamptz) WHERE tenant_id = t;
  IF n <> 1 THEN RAISE EXCEPTION 'FAIL: an on-demand-only week must still be due for the cron, got %', n; END IF;

  RAISE NOTICE 'OK 245 insights on-demand';
END $$;
ROLLBACK;
