-- PRODUCTION proof for migrations 239/240 in WARN (GOAL AC-5). Run: bash scripts/prod-sql.sh supabase/tests/prod/identity_warn_proof.sql
-- Registers a throwaway UNVERIFIED probe device on the SoReelX tenant (test mode, no subscription), asserts it still
-- gets today's answers under warn, that warn recorded one would-refuse row per surface, and that sdk_version came from
-- the x-paycraft-sdk header. The api key is read into a variable inside SQL and never printed.
-- Clean up afterwards with supabase/tests/prod/identity_probe_cleanup.sql.
DO $$
DECLARE
  t   CONSTANT uuid := 'b3236e48-f677-43cf-9f89-b91de3a86ac8';
  em  CONSTANT text := 'identity-probe-240@paycraft.invalid';
  k   text; tok text; j jsonb; n int; dev uuid;
BEGIN
  IF _identity_mode(t) IS DISTINCT FROM 'warn' THEN RAISE EXCEPTION 'FAIL tenant not in warn'; END IF;
  SELECT api_key_test INTO k FROM tenants WHERE id = t;

  PERFORM set_config('request.headers', '{"x-paycraft-sdk":"probe-240"}', true);
  tok := (register_device(em, 'android', 'identity-probe', 'identity-probe-240', 'test', k))->>'server_token';
  IF tok IS NULL THEN RAISE EXCEPTION 'FAIL probe did not register'; END IF;
  SELECT id INTO dev FROM registered_devices WHERE device_token = tok;
  IF (SELECT identity_verified FROM registered_devices WHERE id = dev) THEN RAISE EXCEPTION 'FAIL probe is verified'; END IF;
  IF (SELECT sdk_version FROM registered_devices WHERE id = dev) IS DISTINCT FROM 'probe-240' THEN RAISE EXCEPTION 'FAIL sdk_version not captured'; END IF;

  -- today's answers for an unverified device without a subscription
  IF is_premium(tok, k) THEN RAISE EXCEPTION 'FAIL is_premium'; END IF;
  IF check_premium_with_device(tok, k) IS DISTINCT FROM jsonb_build_object('is_premium', false, 'token_valid', true, 'email', em)
    THEN RAISE EXCEPTION 'FAIL check_premium_with_device'; END IF;
  j := get_active_devices(tok, k);
  IF jsonb_array_length(j) <> 1 OR (j->0->>'this_device')::boolean IS NOT TRUE THEN RAISE EXCEPTION 'FAIL get_active_devices'; END IF;
  IF entitlement_owns(tok, k, 'probe-sku') THEN RAISE EXCEPTION 'FAIL entitlement_owns'; END IF;
  IF (SELECT count(*) FROM get_billing_issue(tok, k)) <> 0 THEN RAISE EXCEPTION 'FAIL get_billing_issue'; END IF;

  -- warn recorded exactly one row per surface for this device
  SELECT count(*) INTO n FROM tenant_audit_log
   WHERE tenant_id = t AND action = 'identity.would_refuse' AND after_jsonb->>'device_id' = dev::text;
  IF n <> 5 THEN RAISE EXCEPTION 'FAIL expected 5 would-refuse rows for the probe, got %', n; END IF;

  RAISE NOTICE 'ok warn proof: unverified probe answered as before; 5 would-refuse rows; sdk_version captured';
END $$;
