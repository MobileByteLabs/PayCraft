-- 234 — paywall coverage: a new product gets its package at insert, and a product the published tree does not
-- render is reported (and only that one; nothing with no published tree; nothing inactive).
-- Run inside BEGIN … ROLLBACK after migration 234.
DO $$
DECLARE
  t       UUID;
  weekly  UUID;
  monthly UUID;
  pkg     UUID;
  n       INT;
  r       RECORD;
  tree    JSONB := '{
    "schema_version": 2, "initial_step_id": "paywall",
    "steps": [{"id": "paywall", "name": "Paywall", "is_last_step": true, "components_config": {
      "type": "stack", "dimension": "vertical", "components": [
        {"type": "text", "text_lid": "hero_title"},
        {"type": "package", "package_id": "$rc_monthly", "stack": {"type": "stack", "dimension": "vertical", "components": []}},
        {"type": "purchase_button", "text_lid": "cta"}
      ]}}],
    "localizations": {"en_US": {"hero_title": "Go Pro", "cta": "Continue"}}
  }'::jsonb;
BEGIN
  INSERT INTO tenants (name, owner_email, api_key_test, api_key_live, webhook_secret_test, webhook_secret_live)
  VALUES ('t234', 'o234@x.test', 'pk_test_234a', 'pk_live_234a', 'whsec_t234a', 'whsec_l234a') RETURNING id INTO t;

  -- 1. a new subscription product is packaged at insert, in the tenant's default offering
  INSERT INTO tenant_products (tenant_id, sku, type, display_name, interval, base_price_cents)
  VALUES (t, 'pro-weekly', 'subscription', 'Pro Weekly', 'week', 199) RETURNING id, package_id INTO weekly, pkg;
  IF pkg IS NULL THEN RAISE EXCEPTION 'FAIL 1: package_id is NULL after insert'; END IF;
  SELECT role_identifier INTO r FROM tenant_packages WHERE id = pkg;
  IF r.role_identifier <> '$rc_weekly' THEN RAISE EXCEPTION 'FAIL 1: role % (want $rc_weekly)', r.role_identifier; END IF;
  SELECT count(*) INTO n FROM tenant_offerings WHERE tenant_id = t AND identifier = 'default' AND is_current;
  IF n <> 1 THEN RAISE EXCEPTION 'FAIL 1: % default offering(s)', n; END IF;
  RAISE NOTICE 'ok 1 - a new product is packaged under its role at insert';

  INSERT INTO tenant_products (tenant_id, sku, type, display_name, interval, base_price_cents)
  VALUES (t, 'pro-monthly', 'subscription', 'Pro Monthly', 'month', 999) RETURNING id INTO monthly;

  -- 2. a consumable is not a card and gets no package
  INSERT INTO tenant_products (tenant_id, sku, type, display_name, base_price_cents, grant_quantity)
  VALUES (t, 'coins-100', 'consumable', '100 coins', 99, 100) RETURNING package_id INTO pkg;
  IF pkg IS NOT NULL THEN RAISE EXCEPTION 'FAIL 2: a consumable was packaged'; END IF;
  RAISE NOTICE 'ok 2 - a consumable is not packaged';

  -- 3. no published tree: nothing to report (the SDK seed lists every plan)
  INSERT INTO tenant_paywall (tenant_id, workflow, schema_version, revision) VALUES (t, tree, 2, 1);
  SELECT count(*) INTO n FROM tenant_paywall_coverage(t);
  IF n <> 0 THEN RAISE EXCEPTION 'FAIL 3: % gap(s) with no published tree', n; END IF;
  RAISE NOTICE 'ok 3 - no published tree, no gaps';

  -- 4. published with a monthly card only: weekly is the one gap, named with its role
  UPDATE tenant_paywall SET published_workflow = tree, published_revision = 1 WHERE tenant_id = t;
  SELECT count(*) INTO n FROM tenant_paywall_coverage(t);
  IF n <> 1 THEN RAISE EXCEPTION 'FAIL 4: % gap(s), want 1', n; END IF;
  SELECT * INTO r FROM tenant_paywall_coverage(t);
  IF r.sku <> 'pro-weekly' OR r.role_identifier <> '$rc_weekly' OR r.product_id <> weekly THEN
    RAISE EXCEPTION 'FAIL 4: gap is % / %', r.sku, r.role_identifier;
  END IF;
  IF r.reason NOT LIKE 'pro-weekly is sellable but not on your paywall%' THEN
    RAISE EXCEPTION 'FAIL 4: reason "%"', r.reason;
  END IF;
  RAISE NOTICE 'ok 4 - the unrendered product is reported with its role';

  -- 5. an inactive product is not a gap; a card added to the published tree closes one
  UPDATE tenant_products SET active = false WHERE id = weekly;
  SELECT count(*) INTO n FROM tenant_paywall_coverage(t);
  IF n <> 0 THEN RAISE EXCEPTION 'FAIL 5a: inactive product reported'; END IF;
  UPDATE tenant_products SET active = true WHERE id = weekly;
  UPDATE tenant_paywall
     SET published_workflow = jsonb_set(
           tree, '{steps,0,components_config,components}',
           (tree #> '{steps,0,components_config,components}') ||
           '[{"type":"package","package_id":"$rc_weekly","stack":{"type":"stack","dimension":"vertical","components":[]}}]'::jsonb)
   WHERE tenant_id = t;
  SELECT count(*) INTO n FROM tenant_paywall_coverage(t);
  IF n <> 0 THEN RAISE EXCEPTION 'FAIL 5b: % gap(s) after adding the weekly card', n; END IF;
  RAISE NOTICE 'ok 5 - inactive products are skipped and a published card closes the gap';

  -- 6. a product left unpackaged (pre-234 row) is still reported through 151's mapping
  UPDATE tenant_products SET package_id = NULL WHERE id = monthly;
  UPDATE tenant_paywall SET published_workflow = jsonb_set(tree, '{steps,0,components_config,components}', '[]'::jsonb)
   WHERE tenant_id = t;
  SELECT count(*) INTO n FROM tenant_paywall_coverage(t) WHERE sku = 'pro-monthly' AND role_identifier = '$rc_monthly';
  IF n <> 1 THEN RAISE EXCEPTION 'FAIL 6: unpackaged monthly not reported via its cadence'; END IF;
  RAISE NOTICE 'ok 6 - an unpackaged product is reported through its cadence';

  -- 7. the backfill shape: a NULL package_id row is packaged by the same function
  UPDATE tenant_products tp SET package_id = tenant_products_assign_package(tp.tenant_id, tp.type::text, tp."interval")
   WHERE tp.id = monthly AND tp.package_id IS NULL;
  SELECT k.role_identifier INTO r FROM tenant_products tp JOIN tenant_packages k ON k.id = tp.package_id WHERE tp.id = monthly;
  IF r.role_identifier <> '$rc_monthly' THEN RAISE EXCEPTION 'FAIL 7: backfill role %', r.role_identifier; END IF;
  RAISE NOTICE 'ok 7 - the backfill packages a pre-234 row';

  RAISE NOTICE 'ok - 234 paywall coverage';
END $$;
