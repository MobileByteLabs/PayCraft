-- Assertions for migration 235 (change/cancel need a VERIFIED device).
--   docker exec -i supabase_db_PayCraft psql -U postgres -d postgres -v ON_ERROR_STOP=1 < supabase/tests/235_subscription_mutation_verified_test.sql
-- RED (the 2026-12-07 hole): a device registered with nothing but the subscriber's email reaches their
-- subscription through 197's caller. GREEN: 235's caller refuses it (42501) and still serves a verified device.
BEGIN;
DO $$
DECLARE
  t UUID; kl TEXT; s UUID; r RECORD; sub UUID; n INT;
  tok_attacker CONSTANT TEXT := 'dev-token-235-attacker-aaaaaaaaaa';
  tok_owner    CONSTANT TEXT := 'dev-token-235-owner-vvvvvvvvvvvvvv';
BEGIN
  INSERT INTO tenants (name, owner_email, api_key_test, api_key_live, webhook_secret_test, webhook_secret_live)
  VALUES ('mutation-235','c235@test.local','pk_test_'||gen_random_uuid(),'pk_live_'||gen_random_uuid(),'w','w')
  RETURNING id, api_key_live INTO t, kl;
  INSERT INTO entitlement_subjects DEFAULT VALUES RETURNING id INTO s;
  -- The attacker's device: just the victim's email, never verified (what anon register_device produces).
  -- The owner's device: same subject, identity_verified (what register_verified_device produces).
  INSERT INTO registered_devices (email, device_token, platform, mode, is_active, tenant_id, subject_id, identity_verified)
  VALUES ('victim@x.test', tok_attacker, 'web', 'live', true, t, NULL, false),
         ('victim@x.test', tok_owner,    'web', 'live', true, t, s,    true);
  INSERT INTO subscriptions (email, provider, provider_subscription_id, plan, status, current_period_end, mode, tenant_id, subject_id)
  VALUES ('victim@x.test', 'stripe', 'sub_ST235', 'pro-monthly', 'active', now() + interval '20 days', 'live', t, s)
  RETURNING id INTO sub;

  -- 1. The hole, as 197 still answers it (reads keep working for display): the email alone reaches the row.
  SELECT * INTO r FROM subscription_change_caller(tok_attacker, kl);
  IF r.subscription_id IS DISTINCT FROM sub THEN RAISE EXCEPTION 'FAIL: precondition — 197 caller should reach the row by email'; END IF;

  -- 2. 235 refuses the unverified device with 42501 (→ 403 identity_not_verified).
  BEGIN
    PERFORM * FROM subscription_mutation_caller(tok_attacker, kl);
    RAISE EXCEPTION 'FAIL: unverified device reached the subscription for a mutation';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;

  -- 3. The verified owner still gets their subscription.
  SELECT * INTO r FROM subscription_mutation_caller(tok_owner, kl);
  IF r.subscription_id IS DISTINCT FROM sub OR r.provider <> 'stripe' OR r.provider_subscription_id <> 'sub_ST235' THEN
    RAISE EXCEPTION 'FAIL: verified owner lookup %', r;
  END IF;

  -- 4. Unknown token → 28000 and unknown key → refused (both → 401), never 42501.
  BEGIN
    PERFORM * FROM subscription_mutation_caller('dev-token-235-nobody-000000000000', kl);
    RAISE EXCEPTION 'FAIL: unknown token accepted';
  EXCEPTION WHEN invalid_authorization_specification THEN NULL;
  END;
  -- resolve_tenant raises its own error for an unknown key; any refusal other than 42501 maps to 401.
  BEGIN
    PERFORM * FROM subscription_mutation_caller(tok_owner, 'pk_live_does-not-exist');
    RAISE EXCEPTION 'FAIL: unknown api key accepted';
  EXCEPTION
    WHEN insufficient_privilege THEN RAISE EXCEPTION 'FAIL: unknown api key reported as unverified (42501)';
    WHEN OTHERS THEN IF SQLERRM LIKE 'FAIL:%' THEN RAISE; END IF;
  END;

  -- 5. Not reachable by clients.
  SELECT count(*) INTO n FROM information_schema.routine_privileges
   WHERE routine_name = 'subscription_mutation_caller' AND grantee IN ('anon', 'authenticated', 'PUBLIC');
  IF n <> 0 THEN RAISE EXCEPTION 'FAIL: subscription_mutation_caller is granted to a client role'; END IF;

  RAISE NOTICE 'ok 235: unverified refused (42501), verified served, unknown token/key refused (never 42501), service_role only';
END $$;
ROLLBACK;
