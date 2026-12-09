-- Assertions for migration 240 (every device-token RPC asks _identity_gate; token-less lookups follow the key's mode).
--   docker exec -i supabase_db_PayCraft psql -U postgres -d postgres -v ON_ERROR_STOP=1 < supabase/tests/240_identity_gate_rpcs_test.sql
-- For each RPC: (a) off and warn answer exactly as before 240; (b) enforce + an UNVERIFIED device gets the D7 refusal
-- shape; (c) enforce + a VERIFIED device is unchanged. RED with only 239 applied (the first enforce row fails).
BEGIN;
DO $$
DECLARE
  t UUID; k TEXT; s UUID; m TEXT; j JSONB; n INT; ref TEXT; ok BOOLEAN; caught BOOLEAN;
  tu CONSTANT TEXT := 'dev-token-240-unverified-uuuuuuuu';   -- the attacker's device: victim's email + subject, unverified
  tv CONSTANT TEXT := 'dev-token-240-verified-vvvvvvvvvvv';  -- the victim's own verified device
BEGIN
  INSERT INTO tenants (name, owner_email, api_key_test, api_key_live, webhook_secret_test, webhook_secret_live, max_active_devices)
  VALUES ('gate-240','c240@test.local','pk_test_'||gen_random_uuid(),'pk_live_'||gen_random_uuid(),'w','w', 10)
  RETURNING id, api_key_live INTO t, k;
  INSERT INTO entitlement_subjects DEFAULT VALUES RETURNING id INTO s;
  INSERT INTO registered_devices (email, device_token, platform, mode, is_active, tenant_id, subject_id, identity_verified, device_name)
  VALUES ('victim@x.test', tu, 'web', 'live', true, t, s, false, 'attacker'),
         ('victim@x.test', tv, 'web', 'live', true, t, s, true,  'victim-phone'),
         ('victim@x.test', 'dev-token-240-spare-off-0000000', 'web', 'live', true, t, s, true, 'spare-off'),
         ('victim@x.test', 'dev-token-240-spare-warn-000000', 'web', 'live', true, t, s, true, 'spare-warn'),
         ('victim@x.test', 'dev-token-240-spare-enf-0000000', 'web', 'live', true, t, s, true, 'spare-enf');
  INSERT INTO subscriptions (email, provider, provider_subscription_id, plan, status, current_period_end, mode, tenant_id, subject_id)
  VALUES ('victim@x.test', 'stripe', 'sub_240', 'pro-monthly', 'active', now() + interval '20 days', 'live', t, s);
  INSERT INTO billing_issues (tenant_id, provider, provider_subscription_id, email, plan, mode, hosted_invoice_url, resolve_by)
  VALUES (t, 'stripe', 'sub_240', 'victim@x.test', 'pro-monthly', 'live', 'https://invoice.stripe.com/i/240', now() + interval '3 days');
  INSERT INTO entitlement_records (app_user_id, tenant_id, provider, product_id, stable_txn_id, canonical_state, expires_at, latest_event_ts)
  VALUES ('victim@x.test', t, 'stripe', 'pro-monthly', 'txn_240', 'active', now() + interval '20 days', now());

  -- (a) off and warn: today's answers, byte for byte.
  FOREACH m IN ARRAY ARRAY['off','warn'] LOOP
    UPDATE tenants SET identity_enforcement = m WHERE id = t;
    IF NOT is_premium(tu, k) THEN RAISE EXCEPTION 'FAIL % is_premium changed', m; END IF;
    IF check_premium_with_device(tu, k) IS DISTINCT FROM '{"is_premium":true,"token_valid":true,"email":"victim@x.test"}'::jsonb
      THEN RAISE EXCEPTION 'FAIL % check_premium', m; END IF;
    IF NOT entitlement_owns(tu, k, 'pro-monthly') THEN RAISE EXCEPTION 'FAIL % entitlement_owns', m; END IF;
    IF entitlement_balance_get(tu, k, 'coins') IS DISTINCT FROM 0 THEN RAISE EXCEPTION 'FAIL % balance_get', m; END IF;
    IF jsonb_array_length(get_active_devices(tu, k)) < 2 THEN RAISE EXCEPTION 'FAIL % device list', m; END IF;
    IF (SELECT hosted_invoice_url FROM get_billing_issue(tu, k)) IS NULL THEN RAISE EXCEPTION 'FAIL % billing url', m; END IF;
    SELECT id::text INTO ref FROM registered_devices WHERE device_name = 'spare-'||m AND tenant_id = t;
    IF (sign_out_device(tu, ref, k)->>'signed_out')::boolean IS NOT TRUE THEN RAISE EXCEPTION 'FAIL % sign_out', m; END IF;
    UPDATE registered_devices SET is_active = true, revoked_at = NULL WHERE id::text = ref;
    IF (revoke_device(tu, 'dev-token-240-spare-'||CASE m WHEN 'off' THEN 'off-0000000' ELSE 'warn-000000' END, k)->>'revoked')::boolean IS NOT TRUE
      THEN RAISE EXCEPTION 'FAIL % revoke', m; END IF;
    IF (transfer_to_device(tu, tu, k)->>'transferred')::boolean IS NOT TRUE THEN RAISE EXCEPTION 'FAIL % transfer', m; END IF;
    IF NOT has_active_subscription('victim@x.test', k) THEN RAISE EXCEPTION 'FAIL % has_active_subscription', m; END IF;
    SELECT count(*) INTO n FROM get_entitlements('victim@x.test', k);
    IF n <> 1 THEN RAISE EXCEPTION 'FAIL % get_entitlements rows %', m, n; END IF;
  END LOOP;
  -- warn left would-refuse rows for the unverified device; off left none from the same calls
  SELECT count(*) INTO n FROM tenant_audit_log WHERE tenant_id = t AND action = 'identity.would_refuse';
  IF n = 0 THEN RAISE EXCEPTION 'FAIL warn recorded no would-refuse rows'; END IF;

  -- (b) enforce + the unverified device: D7 refusal shapes, nothing changed.
  UPDATE tenants SET identity_enforcement = 'enforce' WHERE id = t;
  IF is_premium(tu, k) THEN RAISE EXCEPTION 'FAIL enforce is_premium'; END IF;
  IF check_premium_with_device(tu, k) IS DISTINCT FROM '{"is_premium":false,"token_valid":true}'::jsonb THEN RAISE EXCEPTION 'FAIL enforce check_premium'; END IF;
  IF entitlement_owns(tu, k, 'pro-monthly') THEN RAISE EXCEPTION 'FAIL enforce entitlement_owns'; END IF;
  caught := false;
  BEGIN PERFORM entitlement_balance_get(tu, k, 'coins'); EXCEPTION WHEN insufficient_privilege THEN caught := true; END;
  IF NOT caught THEN RAISE EXCEPTION 'FAIL enforce balance_get did not raise 42501'; END IF;
  IF get_active_devices(tu, k) <> '[]'::jsonb THEN RAISE EXCEPTION 'FAIL enforce device list'; END IF;
  IF (SELECT count(*) FROM get_billing_issue(tu, k)) <> 1 THEN RAISE EXCEPTION 'FAIL enforce billing row missing'; END IF;
  IF (SELECT hosted_invoice_url FROM get_billing_issue(tu, k)) IS NOT NULL THEN RAISE EXCEPTION 'FAIL enforce billing url leaked'; END IF;
  SELECT id::text INTO ref FROM registered_devices WHERE device_name = 'spare-enf' AND tenant_id = t;
  IF sign_out_device(tu, ref, k) IS DISTINCT FROM '{"signed_out":false,"reason":"identity_not_verified"}'::jsonb THEN RAISE EXCEPTION 'FAIL enforce sign_out'; END IF;
  IF revoke_device(tu, 'dev-token-240-spare-enf-0000000', k) IS DISTINCT FROM '{"revoked":false,"reason":"identity_not_verified"}'::jsonb THEN RAISE EXCEPTION 'FAIL enforce revoke'; END IF;
  IF transfer_to_device(tu, tu, k) IS DISTINCT FROM '{"transferred":false,"reason":"identity_not_verified"}'::jsonb THEN RAISE EXCEPTION 'FAIL enforce transfer'; END IF;
  IF (SELECT is_active FROM registered_devices WHERE device_name = 'spare-enf' AND tenant_id = t) IS NOT TRUE THEN RAISE EXCEPTION 'FAIL enforce refusal still deactivated the target'; END IF;
  IF has_active_subscription('victim@x.test', k) THEN RAISE EXCEPTION 'FAIL enforce has_active_subscription'; END IF;
  SELECT count(*) INTO n FROM get_entitlements('victim@x.test', k);
  IF n <> 0 THEN RAISE EXCEPTION 'FAIL enforce get_entitlements returned % rows', n; END IF;

  -- token-less lookups stay open to service_role (edge functions) under enforce
  PERFORM set_config('request.jwt.claims', '{"role":"service_role"}', true);
  IF NOT has_active_subscription('victim@x.test', k) THEN RAISE EXCEPTION 'FAIL enforce service_role has_active_subscription'; END IF;
  SELECT count(*) INTO n FROM get_entitlements('victim@x.test', k);
  IF n <> 1 THEN RAISE EXCEPTION 'FAIL enforce service_role get_entitlements'; END IF;
  PERFORM set_config('request.jwt.claims', '', true);

  -- (c) enforce + the verified device: unchanged.
  IF NOT is_premium(tv, k) THEN RAISE EXCEPTION 'FAIL enforce refused a verified device'; END IF;
  IF check_premium_with_device(tv, k) IS DISTINCT FROM '{"is_premium":true,"token_valid":true,"email":"victim@x.test"}'::jsonb THEN RAISE EXCEPTION 'FAIL enforce verified check_premium'; END IF;
  IF NOT entitlement_owns(tv, k, 'pro-monthly') THEN RAISE EXCEPTION 'FAIL enforce verified entitlement_owns'; END IF;
  IF entitlement_balance_get(tv, k, 'coins') IS DISTINCT FROM 0 THEN RAISE EXCEPTION 'FAIL enforce verified balance_get'; END IF;
  IF jsonb_array_length(get_active_devices(tv, k)) < 2 THEN RAISE EXCEPTION 'FAIL enforce verified device list'; END IF;
  IF (SELECT hosted_invoice_url FROM get_billing_issue(tv, k)) IS NULL THEN RAISE EXCEPTION 'FAIL enforce verified billing url'; END IF;
  IF (sign_out_device(tv, ref, k)->>'signed_out')::boolean IS NOT TRUE THEN RAISE EXCEPTION 'FAIL enforce verified sign_out'; END IF;
  IF (transfer_to_device(tv, tv, k)->>'transferred')::boolean IS NOT TRUE THEN RAISE EXCEPTION 'FAIL enforce verified transfer'; END IF;

  -- unknown token behaves exactly as before under enforce (each RPC's own early return)
  IF is_premium('dev-token-240-nobody-000000000000', k) THEN RAISE EXCEPTION 'FAIL enforce unknown token premium'; END IF;
  IF check_premium_with_device('dev-token-240-nobody-000000000000', k) IS DISTINCT FROM '{"is_premium":false,"token_valid":false}'::jsonb
    THEN RAISE EXCEPTION 'FAIL enforce unknown token check_premium'; END IF;

  RAISE NOTICE 'ok 240: off/warn unchanged, enforce refuses the unverified device on every RPC (D7 shapes), verified unchanged, service_role keeps token-less lookups';
END $$;
ROLLBACK;
