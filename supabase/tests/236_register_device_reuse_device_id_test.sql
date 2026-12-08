-- Assertions for migration 236 (register_device reuses a token only for the device that owns it).
--   docker exec -i supabase_db_PayCraft psql -U postgres -d postgres -v ON_ERROR_STOP=1 < supabase/tests/236_register_device_reuse_device_id_test.sql
-- RED before 236: email + device name + platform (all public) returned the victim's live, verified token.
BEGIN;
DO $$
DECLARE
  t UUID; kl TEXT; s UUID; j JSONB; n INT;
  victim_tok CONSTANT TEXT := 'srv_236victimaaaaaaaaaaaaaaaaaaaaa';
  victim_dev CONSTANT TEXT := 'victim-device-random-1234';
BEGIN
  INSERT INTO tenants (name, owner_email, api_key_test, api_key_live, webhook_secret_test, webhook_secret_live, max_active_devices)
  VALUES ('reuse-236','c236@test.local','pk_test_'||gen_random_uuid(),'pk_live_'||gen_random_uuid(),'w','w', 2)
  RETURNING id, api_key_live INTO t, kl;
  INSERT INTO entitlement_subjects DEFAULT VALUES RETURNING id INTO s;
  INSERT INTO registered_devices (email, device_token, platform, device_name, device_id, mode, is_active, tenant_id, subject_id, identity_verified)
  VALUES ('victim@x.test', victim_tok, 'ios', 'iPhone', victim_dev, 'live', true, t, s, true);

  -- 1. Attacker: same email, name and platform, its own device id → a NEW token, never the victim's.
  j := register_device('victim@x.test', 'ios', 'iPhone', 'attacker-device-9999', 'live', kl);
  IF j->>'server_token' = victim_tok THEN RAISE EXCEPTION 'FAIL: attacker received the victim''s token'; END IF;
  SELECT count(*) INTO n FROM registered_devices WHERE device_token = j->>'server_token' AND identity_verified;
  IF n <> 0 THEN RAISE EXCEPTION 'FAIL: attacker token is verified'; END IF;

  -- 2. No device id at all → never a reuse either.
  j := register_device('victim@x.test', 'ios', 'iPhone', NULL, 'live', kl);
  IF j->>'server_token' = victim_tok THEN RAISE EXCEPTION 'FAIL: NULL device id received the victim''s token'; END IF;

  -- 3. The real device signing in again keeps its seat and token.
  j := register_device('victim@x.test', 'ios', 'iPhone', victim_dev, 'live', kl);
  IF j->>'server_token' IS DISTINCT FROM victim_tok THEN RAISE EXCEPTION 'FAIL: owner re-sign-in lost its token: %', j; END IF;

  -- 4. Pending rows (over the limit): the attacker cannot pick up someone else's pending token either.
  --    Limit is 2 and two seats are now active (victim + attacker from step 1), so new sign-ins are pending.
  j := register_device('victim@x.test', 'android', 'Pixel', 'owner-pixel-55555555', 'live', kl);
  IF (j->>'conflict')::boolean IS NOT TRUE THEN RAISE EXCEPTION 'FAIL: precondition — expected a pending sign-in: %', j; END IF;
  PERFORM 1 FROM registered_devices WHERE device_token = j->>'server_token' AND NOT is_active;
  IF NOT FOUND THEN RAISE EXCEPTION 'FAIL: precondition — pending row not inactive'; END IF;
  IF (register_device('victim@x.test', 'android', 'Pixel', 'attacker-pixel-7777777', 'live', kl))->>'server_token' = j->>'server_token' THEN
    RAISE EXCEPTION 'FAIL: attacker received another device''s pending token';
  END IF;
  IF (register_device('victim@x.test', 'android', 'Pixel', 'owner-pixel-55555555', 'live', kl))->>'server_token' IS DISTINCT FROM j->>'server_token' THEN
    RAISE EXCEPTION 'FAIL: the pending device lost its own pending row (200 regression)';
  END IF;

  RAISE NOTICE 'ok 236: reuse only with the matching device id (active + pending); attacker and NULL id get fresh unverified tokens';
END $$;
ROLLBACK;
