-- Assertions for migration 247: timed access passes — a one_time product with access_duration_hours.
-- The upsert must persist it, reject it on any non-one_time type (not silently drop it), the backstop
-- constraint must hold, and paycraft_timed_period_end must stack and lapse.
BEGIN;
DO $$
DECLARE
  t UUID; pid UUID; dur INT; raised BOOLEAN;
  base TIMESTAMPTZ := '2026-12-24T00:00:00Z';
BEGIN
  INSERT INTO tenants (name, owner_email, api_key_test, api_key_live, webhook_secret_test, webhook_secret_live)
  VALUES ('t247','e247@test.local','pk_test_'||gen_random_uuid(),'pk_live_'||gen_random_uuid(),'w','w') RETURNING id INTO t;

  -- 1. a one_time day pass stores its duration (the SILENT-DROP guard — a dropped duration grants lifetime)
  SELECT tenant_products_upsert(jsonb_build_object(
    'tenant_id', t::text, 'sku','day-pass', 'type','one_time', 'display_name','Day Pass',
    'base_price_cents', 199, 'access_duration_hours', 24)) INTO pid;
  SELECT access_duration_hours INTO dur FROM tenant_products WHERE id = pid;
  IF dur IS DISTINCT FROM 24 THEN RAISE EXCEPTION 'FAIL 1: access_duration_hours not persisted (got %)', dur; END IF;
  RAISE NOTICE 'ok 1 - one_time day pass stores 24h';

  -- 2. access_duration_hours on a SUBSCRIPTION is rejected with a reason, never stored
  raised := false;
  BEGIN
    PERFORM tenant_products_upsert(jsonb_build_object(
      'tenant_id', t::text, 'sku','sub-bad', 'type','subscription', 'display_name','Bad',
      'interval','month', 'access_duration_hours', 24));
  EXCEPTION WHEN check_violation THEN raised := true;
  END;
  IF NOT raised THEN RAISE EXCEPTION 'FAIL 2: duration on a subscription was accepted'; END IF;
  RAISE NOTICE 'ok 2 - duration rejected on a subscription';

  -- 3. a one_time with NO duration is a lifetime grant (NULL stored), still valid
  SELECT tenant_products_upsert(jsonb_build_object(
    'tenant_id', t::text, 'sku','lifetime-pass', 'type','one_time', 'display_name','Lifetime')) INTO pid;
  IF (SELECT access_duration_hours FROM tenant_products WHERE id = pid) IS NOT NULL THEN
    RAISE EXCEPTION 'FAIL 3: a one_time with no duration must be NULL (lifetime)'; END IF;
  RAISE NOTICE 'ok 3 - one_time without duration stays lifetime (NULL)';

  -- 4. the backstop CONSTRAINT refuses a direct write bypassing the upsert
  raised := false;
  BEGIN
    UPDATE tenant_products SET type = 'subscription', interval = 'month' WHERE sku = 'day-pass' AND tenant_id = t;
  EXCEPTION WHEN check_violation THEN raised := true;
  END;
  IF NOT raised THEN RAISE EXCEPTION 'FAIL 4: constraint let a timed pass become a subscription'; END IF;
  RAISE NOTICE 'ok 4 - constraint backstops a direct bypass';

  -- 5. paycraft_timed_period_end: no prior → +hours; prior in future → stacks; prior in past → from now
  IF paycraft_timed_period_end(24, base, NULL) <> base + INTERVAL '24 hours' THEN
    RAISE EXCEPTION 'FAIL 5a: fresh 24h pass'; END IF;
  IF paycraft_timed_period_end(24, base, base + INTERVAL '10 hours') <> base + INTERVAL '34 hours' THEN
    RAISE EXCEPTION 'FAIL 5b: stacking 24h onto 10h remaining'; END IF;
  IF paycraft_timed_period_end(24, base, base - INTERVAL '5 hours') <> base + INTERVAL '24 hours' THEN
    RAISE EXCEPTION 'FAIL 5c: a lapsed prior must not stack'; END IF;
  -- and it must be a real expiry, not a lifetime horizon
  IF paycraft_timed_period_end(48, base, NULL) >= base + INTERVAL '100 years' THEN
    RAISE EXCEPTION 'FAIL 5d: a pass must lapse, unlike a lifetime grant'; END IF;
  RAISE NOTICE 'ok 5 - timed_period_end stacks, resets after lapse, and expires';

  RAISE NOTICE 'ALL 247 TIMED ACCESS PASS TESTS PASSED';
END $$;
ROLLBACK;
