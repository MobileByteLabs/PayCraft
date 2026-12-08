-- Assertions for migration 238 (cancel_subscription changes nothing; get_subscription drops provider/tenant/subject ids).
--   docker exec -i supabase_db_PayCraft psql -U postgres -d postgres -v ON_ERROR_STOP=1 < supabase/tests/238_cancel_rpc_truthful_get_subscription_narrow_test.sql
-- RED before 238: cancel_subscription('stripe', <someone's sub id>, <public key>) flipped cancel_at_period_end and
-- answered true; get_subscription handed out provider_subscription_id / provider_customer_id.
BEGIN;
DO $$
DECLARE
  t UUID; kl TEXT; j JSONB; n INT; ok BOOLEAN;
  tok CONSTANT TEXT := 'dev-token-238-aaaaaaaaaaaaaaaaaaaa';
BEGIN
  INSERT INTO tenants (name, owner_email, api_key_test, api_key_live, webhook_secret_test, webhook_secret_live)
  VALUES ('hard-238','c238@test.local','pk_test_'||gen_random_uuid(),'pk_live_'||gen_random_uuid(),'w','w')
  RETURNING id, api_key_live INTO t, kl;
  INSERT INTO registered_devices (email, device_token, platform, mode, is_active, tenant_id)
  VALUES ('payer@x.test', tok, 'web', 'live', true, t);
  INSERT INTO subscriptions (email, provider, provider_customer_id, provider_subscription_id, plan, status, current_period_end, mode, tenant_id, trial_end)
  VALUES ('payer@x.test', 'stripe', 'cus_238', 'sub_238', 'pro-monthly', 'active', now() + interval '20 days', 'live', t, now() + interval '3 days');

  -- 1. cancel_subscription: false for a PSP subscription, and the row is untouched.
  ok := cancel_subscription('stripe', 'sub_238', kl);
  IF ok IS DISTINCT FROM false THEN RAISE EXCEPTION 'FAIL: cancel_subscription accepted a PSP cancel'; END IF;
  SELECT count(*) INTO n FROM subscriptions WHERE provider_subscription_id = 'sub_238' AND cancel_at_period_end IS TRUE;
  IF n <> 0 THEN RAISE EXCEPTION 'FAIL: cancel_subscription flagged the row'; END IF;
  -- still false for stores, still refuses a bad key
  IF cancel_subscription('google_play', 'x', kl) IS DISTINCT FROM false THEN RAISE EXCEPTION 'FAIL: store cancel'; END IF;
  BEGIN PERFORM cancel_subscription('stripe', 'sub_238', 'pk_live_nope'); RAISE EXCEPTION 'FAIL: bad key accepted';
  EXCEPTION WHEN OTHERS THEN IF SQLERRM LIKE 'FAIL:%' THEN RAISE; END IF; END;

  -- 2. get_subscription: same subscription, every field the SDKs decode, no provider/tenant/subject ids.
  SELECT to_jsonb(g) INTO j FROM get_subscription(tok, kl) g LIMIT 1;
  IF j IS NULL THEN RAISE EXCEPTION 'FAIL: get_subscription returned nothing'; END IF;
  IF j->>'email' <> 'payer@x.test' OR j->>'provider' <> 'stripe' OR j->>'plan' <> 'pro-monthly' OR j->>'status' <> 'active'
     OR j->>'current_period_end' IS NULL OR (j->>'cancel_at_period_end') IS NULL OR j->>'trial_end' IS NULL OR j->>'id' IS NULL THEN
    RAISE EXCEPTION 'FAIL: an SDK field is missing: %', j;
  END IF;
  IF j ? 'provider_subscription_id' OR j ? 'provider_customer_id' OR j ? 'tenant_id' OR j ? 'subject_id' THEN
    RAISE EXCEPTION 'FAIL: get_subscription still leaks ids: %', j;
  END IF;
  -- unknown token → empty, as before
  SELECT count(*) INTO n FROM get_subscription('dev-token-238-nobody-000000000', kl);
  IF n <> 0 THEN RAISE EXCEPTION 'FAIL: unknown token returned rows'; END IF;

  -- 3. Grants unchanged for the SDK: anon may call both.
  IF NOT has_function_privilege('anon', 'public.get_subscription(text,text)', 'execute') THEN RAISE EXCEPTION 'FAIL: anon lost get_subscription'; END IF;
  IF NOT has_function_privilege('anon', 'public.cancel_subscription(text,text,text)', 'execute') THEN RAISE EXCEPTION 'FAIL: anon lost cancel_subscription'; END IF;

  RAISE NOTICE 'ok 238: cancel_subscription changes nothing (false), get_subscription keeps SDK fields and drops ids, grants kept';
END $$;
ROLLBACK;
