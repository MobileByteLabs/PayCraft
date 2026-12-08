-- PRODUCTION proof for the ENFORCE half of migrations 239–241 (GOAL AC-6). Run:
--   bash scripts/prod-sql.sh supabase/tests/prod/identity_enforce_proof.sql
-- Keys and tokens live only in plpgsql variables. Uses the SoReelX tenant's active TEST subscriber: an UNVERIFIED probe
-- device registered with that email (premium under warn — the hole) and a VERIFIED control device (a fixture row, like
-- the local 240 test). Switches the tenant to ENFORCE and LEAVES it there for the winback HTTP check;
-- identity_enforce_restore.sql puts it back to warn and deletes both probes — ALWAYS run it next.
-- Pre-check (2026-12-08): the tenant had 0 active devices and 0 live subscriptions, so the enforce window touches no one.
DO $$
DECLARE
  t  CONSTANT uuid := 'b3236e48-f677-43cf-9f89-b91de3a86ac8';
  k text; em text; ut text; vt text; j jsonb;
BEGIN
  IF _identity_mode(t) IS DISTINCT FROM 'warn' THEN RAISE EXCEPTION 'FAIL tenant not in warn at start'; END IF;
  SELECT api_key_test INTO k FROM tenants WHERE id = t;
  SELECT email INTO em FROM subscriptions
   WHERE tenant_id = t AND mode = 'test' AND status IN ('active','trialing') AND current_period_end > now() LIMIT 1;
  IF em IS NULL THEN RAISE EXCEPTION 'FAIL fixture: no active test subscriber on the tenant'; END IF;

  ut := (register_device(em, 'android', 'identity-probe-02', 'identity-probe-02-u', 'test', k)) ->> 'server_token';
  IF ut IS NULL THEN RAISE EXCEPTION 'FAIL probe not registered (device limit?)'; END IF;
  IF (SELECT identity_verified FROM registered_devices WHERE device_token = ut) THEN RAISE EXCEPTION 'FAIL probe came out verified'; END IF;
  vt := 'srv_identityprobe02v' || md5(random()::text);
  INSERT INTO registered_devices (email, device_token, platform, device_name, device_id, mode, is_active, tenant_id, identity_verified)
  VALUES (lower(em), vt, 'android', 'identity-probe-02', 'identity-probe-02-v', 'test', true, t, true);

  -- warn: the hole — an unverified device that only typed the subscriber's email is premium
  IF NOT is_premium(ut, k) THEN RAISE EXCEPTION 'FAIL warn baseline: probe should be premium via the email'; END IF;

  UPDATE tenants SET identity_enforcement = 'enforce' WHERE id = t;

  IF is_premium(ut, k) THEN RAISE EXCEPTION 'FAIL enforce: unverified device is premium'; END IF;
  IF check_premium_with_device(ut, k) IS DISTINCT FROM '{"is_premium":false,"token_valid":true}'::jsonb THEN RAISE EXCEPTION 'FAIL enforce: check_premium shape / bound email'; END IF;
  IF entitlement_owns(ut, k, (SELECT plan FROM subscriptions WHERE tenant_id = t AND lower(email) = lower(em) AND mode = 'test' LIMIT 1)) THEN RAISE EXCEPTION 'FAIL enforce: entitlement_owns'; END IF;
  IF get_active_devices(ut, k) <> '[]'::jsonb THEN RAISE EXCEPTION 'FAIL enforce: device list not empty'; END IF;
  IF EXISTS (SELECT 1 FROM get_billing_issue(ut, k) WHERE hosted_invoice_url IS NOT NULL) THEN RAISE EXCEPTION 'FAIL enforce: hosted_invoice_url returned'; END IF;
  j := sign_out_device(ut, (SELECT id::text FROM registered_devices WHERE device_token = vt), k);
  IF j IS DISTINCT FROM '{"signed_out":false,"reason":"identity_not_verified"}'::jsonb THEN RAISE EXCEPTION 'FAIL enforce: sign_out %', j; END IF;
  IF has_active_subscription(em, k) THEN RAISE EXCEPTION 'FAIL enforce: has_active_subscription answered anon'; END IF;

  -- the verified device is unchanged
  IF NOT is_premium(vt, k) THEN RAISE EXCEPTION 'FAIL enforce: verified device lost premium'; END IF;
  IF jsonb_array_length(get_active_devices(vt, k)) < 2 THEN RAISE EXCEPTION 'FAIL enforce: verified device list'; END IF;
END $$;
SELECT 'ok enforce-proof: unverified refused (premium/owns/devices/sign-out/invoice/lookup), verified unchanged' AS result;
