-- Assertions for migration 246 (web abandon recovery ledger + RPCs). Run:
--   docker exec -i supabase_db_PayCraft psql -U postgres -d postgres -v ON_ERROR_STOP=1 < supabase/tests/246_web_abandon_recovery_test.sql
-- RED before 246 (no tenant_recovery_config / attempt_recoveries / recovery_* RPCs); GREEN after.
BEGIN;
DO $$
DECLARE
  t UUID; aref UUID; aref2 UUID; v_ref TEXT := 'ref-246'; id1 UUID; id2 UUID; n INT; st TEXT; rev INT; b BOOLEAN;
BEGIN
  INSERT INTO tenants (name, owner_email, api_key_test, api_key_live, webhook_secret_test, webhook_secret_live)
    VALUES ('rec-246','r246@test.local','pk_test_'||gen_random_uuid(),'pk_live_'||gen_random_uuid(),'w','w') RETURNING id INTO t;
  PERFORM set_config('request.jwt.claims', json_build_object('role','service_role')::text, true);

  -- The plan the buyer abandoned (price rides into the AI message + the recovered revenue).
  INSERT INTO tenant_products (tenant_id, sku, type, display_name, interval, base_price_cents, base_currency)
    VALUES (t, 'pro-monthly', 'subscription', 'Pro', 'month', 999, 'USD');

  -- Recovery is OFF by default → due returns nothing even with an eligible abandon.
  INSERT INTO checkout_attempts (tenant_id, provider, mode, outcome, provider_session_id, occurred_at, state, email, plan)
    VALUES (t, 'stripe', 'live', 'abandoned', 'cs_test_246a', now() - interval '3 hours', 'started', 'buyer246@test.local', 'pro-monthly')
    RETURNING id INTO aref;
  SELECT count(*) INTO n FROM recovery_due(now()) WHERE tenant_id = t;
  IF n <> 0 THEN RAISE EXCEPTION 'FAIL: disabled tenant must yield no recoveries, got %', n; END IF;

  -- Turn recovery on (direct insert as service role; the save RPC's own admin-gate is asserted below).
  INSERT INTO tenant_recovery_config (tenant_id, enabled) VALUES (t, true);

  -- A store-lane abandon (Play) and a premium buyer's abandon are both excluded; only the web non-subscriber shows.
  INSERT INTO checkout_attempts (tenant_id, provider, mode, outcome, provider_session_id, occurred_at, state, email, plan)
    VALUES (t, 'google_play', 'live', 'abandoned', 'gp_246', now() - interval '2 hours', 'started', 'store246@test.local', 'pro-monthly');
  INSERT INTO checkout_attempts (tenant_id, provider, mode, outcome, provider_session_id, occurred_at, state, email, plan)
    VALUES (t, 'stripe', 'live', 'payment_failed', 'cs_test_246p', now() - interval '2 hours', 'failed', 'premium246@test.local', 'pro-monthly');
  INSERT INTO subscriptions (tenant_id, mode, email, plan, provider, status)
    VALUES (t, 'live', 'premium246@test.local', 'pro-monthly', 'stripe', 'active');

  SELECT count(*) INTO n FROM recovery_due(now()) WHERE tenant_id = t;
  IF n <> 1 THEN RAISE EXCEPTION 'FAIL: expected exactly the web non-subscriber (1), got % (store/premium not excluded?)', n; END IF;
  IF NOT EXISTS (SELECT 1 FROM recovery_due(now()) WHERE tenant_id = t AND email = 'buyer246@test.local'
                 AND amount_cents = 999 AND currency = 'USD' AND product_name = 'Pro') THEN
    RAISE EXCEPTION 'FAIL: due row missing the joined product price/name'; END IF;

  -- Record the recovery; a second call is idempotent (same id, one row — no double email).
  id1 := recovery_record(t, aref, v_ref, 'buyer246@test.local', 'live', NULL, 'model', 'Still thinking it over?', 'body', 'https://site/checkout?plan=pro-monthly&pc_offer=x');
  id2 := recovery_record(t, aref, v_ref, 'buyer246@test.local', 'live', NULL, 'model', 'dupe', 'dupe', 'dupe');
  IF id1 IS NULL OR id1 <> id2 THEN RAISE EXCEPTION 'FAIL: recovery_record not idempotent (% vs %)', id1, id2; END IF;
  SELECT count(*) INTO n FROM attempt_recoveries WHERE attempt_ref = aref;
  IF n <> 1 THEN RAISE EXCEPTION 'FAIL: expected 1 recovery row for the attempt, got %', n; END IF;

  -- Now that attempt is recorded → due drops it; and the per-buyer cap suppresses a SECOND fresh abandon.
  INSERT INTO checkout_attempts (tenant_id, provider, mode, outcome, provider_session_id, occurred_at, state, email, plan)
    VALUES (t, 'stripe', 'live', 'abandoned', 'cs_test_246b', now() - interval '1 hour', 'started', 'buyer246@test.local', 'pro-monthly')
    RETURNING id INTO aref2;
  SELECT count(*) INTO n FROM recovery_due(now()) WHERE tenant_id = t;
  IF n <> 0 THEN RAISE EXCEPTION 'FAIL: buyer cap should suppress a 2nd abandon within cap_days, got %', n; END IF;

  -- Click, then close the loop by buyer: recovered + revenue from the plan price.
  PERFORM recovery_mark_state(id1, 'clicked');
  SELECT state, clicked_at IS NOT NULL INTO st, b FROM attempt_recoveries WHERE id = id1;
  IF st <> 'clicked' OR b IS DISTINCT FROM true THEN RAISE EXCEPTION 'FAIL: clicked state/clicked_at not set (%, %)', st, b; END IF;

  SELECT recovery_mark_recovered(t, v_ref, 'live') INTO n;
  IF n <> 1 THEN RAISE EXCEPTION 'FAIL: expected 1 recovery stamped recovered, got %', n; END IF;
  SELECT state, revenue_cents INTO st, rev FROM attempt_recoveries WHERE id = id1;
  IF st <> 'recovered' OR rev <> 999 THEN RAISE EXCEPTION 'FAIL: recovered/revenue wrong (%, %)', st, rev; END IF;

  RAISE NOTICE 'OK 246 web abandon recovery';
END $$;
ROLLBACK;

-- The save RPC's admin gate fires for a non-admin caller (service role has no auth.uid()).
BEGIN;
DO $$
DECLARE t UUID;
BEGIN
  INSERT INTO tenants (name, owner_email, api_key_test, api_key_live, webhook_secret_test, webhook_secret_live)
    VALUES ('rec-246b','r246b@test.local','pk_test_'||gen_random_uuid(),'pk_live_'||gen_random_uuid(),'w','w') RETURNING id INTO t;
  PERFORM set_config('request.jwt.claims', json_build_object('role','service_role')::text, true);
  BEGIN
    PERFORM tenant_recovery_config_save(t, true, NULL, NULL, NULL, false);
    RAISE EXCEPTION 'FAIL: save should have refused a non-admin caller';
  EXCEPTION WHEN sqlstate '42501' THEN
    RAISE NOTICE 'OK 246 save admin-gate';
  END;
END $$;
ROLLBACK;

-- T8: a web subscription going active stamps the buyer's open recovery recovered + revenue (the close trigger).
BEGIN;
DO $$
DECLARE t UUID; aref UUID; v_ref TEXT; em TEXT := 'buyer246t8@test.local'; st TEXT; rev INT;
BEGIN
  INSERT INTO tenants (name, owner_email, api_key_test, api_key_live, webhook_secret_test, webhook_secret_live)
    VALUES ('rec-246t8','r246t8@test.local','pk_test_'||gen_random_uuid(),'pk_live_'||gen_random_uuid(),'w','w') RETURNING id INTO t;
  PERFORM set_config('request.jwt.claims', json_build_object('role','service_role')::text, true);
  INSERT INTO tenant_products (tenant_id, sku, type, display_name, interval, base_price_cents, base_currency)
    VALUES (t, 'pro-monthly', 'subscription', 'Pro', 'month', 1299, 'USD');
  INSERT INTO checkout_attempts (tenant_id, provider, mode, outcome, provider_session_id, occurred_at, state, email, plan)
    VALUES (t, 'stripe', 'live', 'abandoned', 'cs_t8', now() - interval '3 hours', 'started', em, 'pro-monthly')
    RETURNING id INTO aref;
  v_ref := encode(extensions.digest(t::text || ':' || lower(em), 'sha256'), 'hex');
  PERFORM recovery_record(t, aref, v_ref, em, 'live', NULL, 'model', 'come back', 'body', 'https://x');

  -- Buyer returns → subscription active → trigger closes the recovery.
  INSERT INTO subscriptions (tenant_id, mode, email, plan, provider, status)
    VALUES (t, 'live', em, 'pro-monthly', 'stripe', 'active');
  SELECT state, revenue_cents INTO st, rev FROM attempt_recoveries WHERE attempt_ref = aref;
  IF st <> 'recovered' OR rev <> 1299 THEN RAISE EXCEPTION 'FAIL T8: subscribe did not close recovery (%, %)', st, rev; END IF;
  RAISE NOTICE 'OK 246 close-on-subscribe';
END $$;
ROLLBACK;
