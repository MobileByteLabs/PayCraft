-- Assertions for migration 244 (per-tenant alert_overrides + daily-digest cadence). Run:
--   docker exec -i supabase_db_PayCraft psql -U postgres -d postgres -v ON_ERROR_STOP=1 < supabase/tests/244_alert_tuning_overrides_daily_digest_test.sql
-- RED before 244 (columns / functions do not exist); GREEN after. The daily summary itself is 229's proven
-- hourly body with a day window (tested by 229's suite); here we gate the two new routing RPCs + the columns.
BEGIN;
DO $$
DECLARE
  ta UUID; tb UUID; n INT; ov JSONB;
BEGIN
  INSERT INTO tenants (name, owner_email, api_key_test, api_key_live, webhook_secret_test, webhook_secret_live)
    VALUES ('tune-244-a','a244@test.local','pk_test_'||gen_random_uuid(),'pk_live_'||gen_random_uuid(),'w','w') RETURNING id INTO ta;
  INSERT INTO tenants (name, owner_email, api_key_test, api_key_live, webhook_secret_test, webhook_secret_live)
    VALUES ('tune-244-b','b244@test.local','pk_test_'||gen_random_uuid(),'pk_live_'||gen_random_uuid(),'w','w') RETURNING id INTO tb;

  -- #5. alert_overrides defaults to '{}' and alert_threshold_overrides returns only tenants that set one.
  IF (SELECT alert_overrides FROM tenants WHERE id = ta) <> '{}'::jsonb THEN RAISE EXCEPTION 'FAIL: alert_overrides default not {}'; END IF;
  UPDATE tenants SET alert_overrides = '{"alerts_spike_min_failures": 50}'::jsonb WHERE id = ta;
  SELECT count(*) INTO n FROM alert_threshold_overrides();
  IF n <> 1 THEN RAISE EXCEPTION 'FAIL: expected 1 tenant with overrides, got %', n; END IF;
  SELECT overrides INTO ov FROM alert_threshold_overrides() WHERE tenant_id = ta;
  IF (ov->>'alerts_spike_min_failures')::int <> 50 THEN RAISE EXCEPTION 'FAIL: override value not surfaced: %', ov; END IF;
  IF EXISTS (SELECT 1 FROM alert_threshold_overrides() WHERE tenant_id = tb) THEN
    RAISE EXCEPTION 'FAIL: a tenant with no override was returned'; END IF;

  -- #7. digest_daily defaults false; attempt_daily_digest_tenants lists only the opted-in tenants.
  INSERT INTO tenant_alert_prefs (tenant_id) VALUES (ta) ON CONFLICT DO NOTHING;
  INSERT INTO tenant_alert_prefs (tenant_id) VALUES (tb) ON CONFLICT DO NOTHING;
  IF (SELECT digest_daily FROM tenant_alert_prefs WHERE tenant_id = ta) IS DISTINCT FROM FALSE THEN
    RAISE EXCEPTION 'FAIL: digest_daily default not false'; END IF;
  SELECT count(*) INTO n FROM attempt_daily_digest_tenants();
  IF n <> 0 THEN RAISE EXCEPTION 'FAIL: expected 0 daily tenants, got %', n; END IF;
  UPDATE tenant_alert_prefs SET digest_daily = TRUE WHERE tenant_id = tb;
  SELECT count(*) INTO n FROM attempt_daily_digest_tenants();
  IF n <> 1 THEN RAISE EXCEPTION 'FAIL: expected 1 daily tenant, got %', n; END IF;
  IF NOT EXISTS (SELECT 1 FROM attempt_daily_digest_tenants() WHERE tenant_id = tb) THEN
    RAISE EXCEPTION 'FAIL: the opted-in tenant was not listed'; END IF;

  -- The daily summary exists and runs (window-copy of the tested hourly summary); empty data → no rows, no error.
  PERFORM set_config('request.jwt.claims', json_build_object('role','service_role')::text, true);
  PERFORM * FROM attempt_daily_abandon_summary(now());
  PERFORM * FROM attempt_daily_decline_summary(now());

  RAISE NOTICE 'OK 244 alert tuning (overrides + daily digest)';
END $$;
ROLLBACK;
