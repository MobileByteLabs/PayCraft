-- Assertions for migration 246 (grant_comp_subscription — complimentary subscription by tenant+email).
--   docker exec -i supabase_db_PayCraft psql -U postgres -d postgres -v ON_ERROR_STOP=1 < supabase/tests/246_grant_comp_subscription_test.sql
BEGIN;
DO $$
DECLARE
  t UUID; t2 UUID; res JSONB; n INT; v_sub UUID; v_end TIMESTAMPTZ; v_end2 TIMESTAMPTZ;
BEGIN
  INSERT INTO tenants (name, owner_email, api_key_test, api_key_live, webhook_secret_test, webhook_secret_live)
  VALUES ('comp-246','c246@test.local','pk_test_'||gen_random_uuid(),'pk_live_'||gen_random_uuid(),'w','w') RETURNING id INTO t;
  INSERT INTO tenants (name, owner_email, api_key_test, api_key_live, webhook_secret_test, webhook_secret_live)
  VALUES ('other-246','o246@test.local','pk_test_'||gen_random_uuid(),'pk_live_'||gen_random_uuid(),'w','w') RETURNING id INTO t2;

  -- 1. A live grant writes BOTH rows and the user reads premium across every path.
  res := grant_comp_subscription(t, '  Owner@X.test ', 'premium-yearly', 'live', 365);
  IF res->>'status' <> 'active' OR res->>'provider' <> 'comp' OR res->>'email' <> 'owner@x.test' THEN
    RAISE EXCEPTION 'FAIL: grant result %', res; END IF;

  -- subscriptions row = is_premium's first EXISTS clause (email lowercased, active, mode, period_end in the future).
  SELECT count(*) INTO n FROM subscriptions s
   WHERE s.email='owner@x.test' AND s.tenant_id=t AND s.mode='live'
     AND s.status='active' AND s.provider='comp' AND s.plan='premium-yearly' AND s.current_period_end > now();
  IF n <> 1 THEN RAISE EXCEPTION 'FAIL: expected 1 active comp subscription, got %', n; END IF;

  -- entitlement_records row keyed on app_user_id = email → the store/web entitlement path + dashboard column.
  IF NOT _store_entitlement_premium_in_mode(t, 'owner@x.test', 'live') THEN
    RAISE EXCEPTION 'FAIL: entitlement path does not read the comp grant as premium'; END IF;
  SELECT count(*) INTO n FROM entitlement_records e
   WHERE e.tenant_id=t AND lower(e.app_user_id)='owner@x.test' AND e.provider='comp'
     AND e.canonical_state='active' AND e.is_sandbox=false AND e.product_id='premium-yearly';
  IF n <> 1 THEN RAISE EXCEPTION 'FAIL: expected 1 live entitlement_records row, got %', n; END IF;

  -- 2. Mode isolation — a live grant is NOT premium in test mode.
  IF _store_entitlement_premium_in_mode(t, 'owner@x.test', 'test') THEN
    RAISE EXCEPTION 'FAIL: a LIVE comp grant leaked into test mode'; END IF;

  -- 3. Idempotent — a re-grant EXTENDS the same rows, never duplicates them.
  SELECT id, current_period_end INTO v_sub, v_end FROM subscriptions WHERE email='owner@x.test' AND tenant_id=t AND mode='live';
  PERFORM pg_sleep(0.01);
  res := grant_comp_subscription(t, 'owner@x.test', 'premium-yearly', 'live', 730);
  SELECT count(*) INTO n FROM subscriptions WHERE email='owner@x.test' AND tenant_id=t AND mode='live';
  IF n <> 1 THEN RAISE EXCEPTION 'FAIL: re-grant duplicated the subscription (% rows)', n; END IF;
  SELECT count(*) INTO n FROM entitlement_records WHERE lower(app_user_id)='owner@x.test' AND tenant_id=t AND provider='comp';
  IF n <> 1 THEN RAISE EXCEPTION 'FAIL: re-grant duplicated the entitlement (% rows)', n; END IF;
  SELECT current_period_end INTO v_end2 FROM subscriptions WHERE email='owner@x.test' AND tenant_id=t AND mode='live';
  IF v_end2 <= v_end THEN RAISE EXCEPTION 'FAIL: re-grant did not extend the period (% not after %)', v_end2, v_end; END IF;

  -- 4. A test-mode grant is sandboxed and never reaches live.
  res := grant_comp_subscription(t, 'sandbox@x.test', 'premium-monthly', 'test', 30);
  IF NOT _store_entitlement_premium_in_mode(t, 'sandbox@x.test', 'test') THEN RAISE EXCEPTION 'FAIL: test grant not premium in test'; END IF;
  IF _store_entitlement_premium_in_mode(t, 'sandbox@x.test', 'live') THEN RAISE EXCEPTION 'FAIL: test grant leaked into live'; END IF;

  -- 5. Tenant isolation — t2 never sees t's grant.
  IF _store_entitlement_premium_in_mode(t2, 'owner@x.test', 'live') THEN RAISE EXCEPTION 'FAIL: cross-tenant entitlement leak'; END IF;

  -- 5b. A PRE-EXISTING row in a DIFFERENT mode must be UPDATED, never collide. The subscriptions unique key
  --     (COALESCE(tenant_id,…), email) is mode-agnostic: one row per (tenant, email). Granting LIVE to a user
  --     who already has a TEST row must flip it, not insert a duplicate (the prod bug this guards).
  INSERT INTO subscriptions (email, provider, provider_subscription_id, plan, status, current_period_end, mode, tenant_id)
  VALUES ('existing@x.test', 'razorpay', 'rzp_existing', 'premium-monthly', 'incomplete', now() + interval '2 days', 'test', t);
  res := grant_comp_subscription(t, 'existing@x.test', 'premium-yearly', 'live', 365);
  IF res->>'status' <> 'active' THEN RAISE EXCEPTION 'FAIL: grant over an existing cross-mode row errored %', res; END IF;
  SELECT count(*) INTO n FROM subscriptions WHERE email='existing@x.test' AND tenant_id=t;
  IF n <> 1 THEN RAISE EXCEPTION 'FAIL: grant duplicated the pre-existing row (% rows)', n; END IF;
  SELECT count(*) INTO n FROM subscriptions WHERE email='existing@x.test' AND tenant_id=t
     AND mode='live' AND status='active' AND provider='comp' AND current_period_end > now();
  IF n <> 1 THEN RAISE EXCEPTION 'FAIL: grant did not flip the pre-existing row to active live comp'; END IF;
  IF NOT _store_entitlement_premium_in_mode(t, 'existing@x.test', 'live') THEN RAISE EXCEPTION 'FAIL: upgraded row not premium in live'; END IF;

  -- 6. Bad input refused.
  BEGIN PERFORM grant_comp_subscription(t, 'not-an-email', 'premium-yearly', 'live', 365); RAISE EXCEPTION 'FAIL: bad email accepted';
  EXCEPTION WHEN raise_exception THEN IF SQLERRM <> 'invalid_email' THEN RAISE; END IF; END;
  BEGIN PERFORM grant_comp_subscription(t, 'x@y.test', 'premium-yearly', 'prod', 365); RAISE EXCEPTION 'FAIL: bad mode accepted';
  EXCEPTION WHEN raise_exception THEN IF SQLERRM <> 'invalid_mode' THEN RAISE; END IF; END;

  RAISE NOTICE '246 grant_comp_subscription: ALL ASSERTIONS PASSED';
END $$;
ROLLBACK;
