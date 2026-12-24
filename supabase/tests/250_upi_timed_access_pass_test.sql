-- Assertions for migration 250: a timed day-pass bought over the UPI-direct lane grants exactly its
-- access_duration_hours (not the ELSE +1-month), and a second pass bought before the first lapses STACKS.
-- Mirrors the web-PSP chokepoint's rule through the one canonical helper (paycraft_timed_period_end).
BEGIN;
DO $$
DECLARE
  t UUID; admin UUID := gen_random_uuid(); pid UUID;
  intent1 UUID; intent2 UUID;
  end1 TIMESTAMPTZ; end2 TIMESTAMPTZ; target TIMESTAMPTZ;
BEGIN
  INSERT INTO tenants (name, owner_email, api_key_test, api_key_live, webhook_secret_test, webhook_secret_live)
  VALUES ('t250','e250@test.local','pk_test_'||gen_random_uuid(),'pk_live_'||gen_random_uuid(),'w','w') RETURNING id INTO t;
  INSERT INTO tenant_admins (tenant_id, user_id, role) VALUES (t, admin, 'owner');
  PERFORM set_config('request.jwt.claims', json_build_object('sub', admin, 'role', 'authenticated')::text, true);

  -- A timed one_time day pass (24h), synced to no store — a UPI-direct sale.
  SELECT tenant_products_upsert(jsonb_build_object(
    'tenant_id', t::text, 'sku','day-pass', 'type','one_time', 'display_name','Day Pass',
    'base_price_cents', 4900, 'access_duration_hours', 24)) INTO pid;

  -- 1. First pass: current_period_end ≈ now + 24h (NOT the ELSE +1 month the old CASE gave a one_time).
  INSERT INTO upi_payment_intents (tenant_id, product_id, reference, vpa, amount_paise, customer_email)
  VALUES (t, pid, 'ref-1', 'merchant@upi', 4900, 'buyer@test.local') RETURNING id INTO intent1;
  PERFORM upi_payment_intent_mark_paid(intent1);
  SELECT current_period_end INTO end1 FROM subscriptions WHERE user_email='buyer@test.local' AND tenant_id=t;
  target := NOW() + INTERVAL '24 hours';
  IF end1 < target - INTERVAL '2 minutes' OR end1 > target + INTERVAL '2 minutes' THEN
    RAISE EXCEPTION 'FAIL 1: timed pass did not grant ~24h (got %, expected ~%)', end1, target; END IF;
  -- guard against the pre-fix behaviour explicitly
  IF end1 > NOW() + INTERVAL '48 hours' THEN
    RAISE EXCEPTION 'FAIL 1b: a 24h pass granted a month (the unfixed ELSE arm): %', end1; END IF;
  RAISE NOTICE 'ok 1 - UPI timed pass grants ~24h';

  -- 2. Second pass before the first lapses STACKS onto the existing window (end1 is ~24h in the future).
  INSERT INTO upi_payment_intents (tenant_id, product_id, reference, vpa, amount_paise, customer_email)
  VALUES (t, pid, 'ref-2', 'merchant@upi', 4900, 'buyer@test.local') RETURNING id INTO intent2;
  PERFORM upi_payment_intent_mark_paid(intent2);
  SELECT current_period_end INTO end2 FROM subscriptions WHERE user_email='buyer@test.local' AND tenant_id=t;
  -- GREATEST(now, end1) = end1 (future), so end2 must be exactly end1 + 24h.
  IF end2 <> end1 + INTERVAL '24 hours' THEN
    RAISE EXCEPTION 'FAIL 2: second pass did not stack (end1=%, end2=%, expected %)', end1, end2, end1 + INTERVAL '24 hours'; END IF;
  RAISE NOTICE 'ok 2 - a second UPI pass stacks, not resets';

  RAISE NOTICE 'ALL 250 UPI TIMED ACCESS PASS TESTS PASSED';
END $$;
ROLLBACK;
