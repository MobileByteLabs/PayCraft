-- Assertions for migration 237 (subscribers:write scope + subscription_server_caller).
--   docker exec -i supabase_db_PayCraft psql -U postgres -d postgres -v ON_ERROR_STOP=1 < supabase/tests/237_subscribers_write_server_caller_test.sql
BEGIN;
DO $$
DECLARE
  t UUID; t2 UUID; r RECORD; sub_test UUID; sub_live UUID; n INT;
BEGIN
  INSERT INTO tenants (name, owner_email, api_key_test, api_key_live, webhook_secret_test, webhook_secret_live)
  VALUES ('server-237','c237@test.local','pk_test_'||gen_random_uuid(),'pk_live_'||gen_random_uuid(),'w','w') RETURNING id INTO t;
  INSERT INTO tenants (name, owner_email, api_key_test, api_key_live, webhook_secret_test, webhook_secret_live)
  VALUES ('other-237','o237@test.local','pk_test_'||gen_random_uuid(),'pk_live_'||gen_random_uuid(),'w','w') RETURNING id INTO t2;
  INSERT INTO subscriptions (email, provider, provider_subscription_id, plan, status, current_period_end, mode, tenant_id)
  VALUES ('buyer@x.test', 'stripe', 'sub_T', 'creator-monthly', 'active', now() + interval '20 days', 'test', t) RETURNING id INTO sub_test;
  INSERT INTO subscriptions (email, provider, provider_subscription_id, plan, status, current_period_end, mode, tenant_id)
  VALUES ('livebuyer@x.test', 'razorpay', 'sub_L', 'creator-monthly', 'active', now() + interval '20 days', 'live', t) RETURNING id INTO sub_live;
  -- Same email, another app: must never be reached through t.
  INSERT INTO subscriptions (email, provider, provider_subscription_id, plan, status, current_period_end, mode, tenant_id)
  VALUES ('buyer@x.test', 'stripe', 'sub_OTHER', 'x', 'active', now() + interval '20 days', 'test', t2);
  -- Expired and cancelled rows are not "live".
  INSERT INTO subscriptions (email, provider, provider_subscription_id, plan, status, current_period_end, mode, tenant_id)
  VALUES ('gone@x.test', 'stripe', 'sub_G', 'creator-monthly', 'active', now() - interval '1 day', 'test', t),
         ('cancelled@x.test', 'stripe', 'sub_C', 'creator-monthly', 'canceled', now() + interval '5 days', 'test', t);

  -- 1. By tenant + email + mode; email is case/space-insensitive; modes never mix.
  SELECT * INTO r FROM subscription_server_caller(t, '  Buyer@X.test ', 'test');
  IF r.subscription_id IS DISTINCT FROM sub_test OR r.provider_subscription_id <> 'sub_T' THEN RAISE EXCEPTION 'FAIL: test-mode lookup %', r; END IF;
  SELECT * INTO r FROM subscription_server_caller(t, 'livebuyer@x.test', 'live');
  IF r.subscription_id IS DISTINCT FROM sub_live OR r.provider <> 'razorpay' THEN RAISE EXCEPTION 'FAIL: live-mode lookup %', r; END IF;
  SELECT count(*) INTO n FROM subscription_server_caller(t, 'buyer@x.test', 'live');
  IF n <> 0 THEN RAISE EXCEPTION 'FAIL: a test-mode subscription answered a live lookup'; END IF;

  -- 2. Tenant isolation, expired, cancelled, unknown → no row.
  SELECT count(*) INTO n FROM subscription_server_caller(t2, 'livebuyer@x.test', 'live');
  IF n <> 0 THEN RAISE EXCEPTION 'FAIL: another tenant reached t''s live row'; END IF;
  SELECT * INTO r FROM subscription_server_caller(t2, 'buyer@x.test', 'test');
  IF r.provider_subscription_id IS DISTINCT FROM 'sub_OTHER' THEN RAISE EXCEPTION 'FAIL: t2 should see only its own row %', r; END IF;
  SELECT count(*) INTO n FROM subscription_server_caller(t, 'gone@x.test', 'test');
  IF n <> 0 THEN RAISE EXCEPTION 'FAIL: expired subscription returned'; END IF;
  SELECT count(*) INTO n FROM subscription_server_caller(t, 'cancelled@x.test', 'test');
  IF n <> 0 THEN RAISE EXCEPTION 'FAIL: cancelled subscription returned'; END IF;

  -- 3. Bad input refused.
  BEGIN PERFORM * FROM subscription_server_caller(t, 'buyer@x.test', 'prod'); RAISE EXCEPTION 'FAIL: bad mode accepted';
  EXCEPTION WHEN invalid_parameter_value THEN NULL; END;
  BEGIN PERFORM * FROM subscription_server_caller(t, '  ', 'test'); RAISE EXCEPTION 'FAIL: blank email accepted';
  EXCEPTION WHEN invalid_parameter_value THEN NULL; END;

  -- 4. The scope is grantable now; an unknown one still is not.
  INSERT INTO tenant_api_keys (tenant_id, name, key_hash, key_prefix, scopes)
  VALUES (t, 'srv', encode(digest('pcsk_237_test', 'sha256'), 'hex'), 'pcsk_237', ARRAY['subscribers:read','subscribers:write']);
  SELECT count(*) INTO n FROM tenant_api_key_verify('pcsk_237_test') v WHERE 'subscribers:write' = ANY (v.scopes);
  IF n <> 1 THEN RAISE EXCEPTION 'FAIL: verify does not report subscribers:write'; END IF;
  BEGIN
    INSERT INTO tenant_api_keys (tenant_id, name, key_hash, key_prefix, scopes)
    VALUES (t, 'bad', encode(digest('pcsk_237_bad', 'sha256'), 'hex'), 'pcsk_bad', ARRAY['subscribers:delete']);
    RAISE EXCEPTION 'FAIL: unknown scope accepted';
  EXCEPTION WHEN check_violation THEN NULL;
  END;

  -- 5. Service role only.
  SELECT count(*) INTO n FROM information_schema.routine_privileges
   WHERE routine_name = 'subscription_server_caller' AND grantee IN ('anon', 'authenticated', 'PUBLIC');
  IF n <> 0 THEN RAISE EXCEPTION 'FAIL: subscription_server_caller is granted to a client role'; END IF;

  RAISE NOTICE 'ok 237: lookup by tenant+email+mode (isolated, live rows only), bad input refused, scope grantable, service_role only';
END $$;
ROLLBACK;
