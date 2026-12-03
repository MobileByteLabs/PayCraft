-- 233 — billing issues: one open row per subscription, the SDK sees its own open issue (and nothing once it is
-- resolved), and 'billing_issue' is an allowed owner alert kind.
-- Run inside BEGIN … ROLLBACK after migration 233.
DO $$
DECLARE
  t     UUID;
  other UUID;
  r     RECORD;
  n     INT;
BEGIN
  INSERT INTO tenants (name, owner_email, api_key_test, api_key_live, webhook_secret_test, webhook_secret_live)
  VALUES ('t233', 'o233@x.test', 'pk_test_233a', 'pk_live_233a', 'whsec_t233a', 'whsec_l233a') RETURNING id INTO t;
  INSERT INTO tenants (name, owner_email, api_key_test, api_key_live, webhook_secret_test, webhook_secret_live)
  VALUES ('t233b', 'o233b@x.test', 'pk_test_233b', 'pk_live_233b', 'whsec_t233b', 'whsec_l233b') RETURNING id INTO other;

  -- the device: live mode, this tenant
  INSERT INTO registered_devices (device_token, email, platform, device_name, device_id, mode, tenant_id, is_active)
  VALUES ('dev-233', 'Buyer233@X.test', 'android', 'Pixel', 'dev-233-id', 'live', t, true);

  -- 1. one OPEN issue per (provider, subscription); a second open insert is refused
  INSERT INTO billing_issues (tenant_id, provider, provider_subscription_id, email, plan, mode, hosted_invoice_url, resolve_by)
  VALUES (t, 'stripe', 'sub_233', 'buyer233@x.test', 'pro-monthly', 'live', 'https://invoice.stripe.com/i/233', now() + interval '3 days');
  BEGIN
    INSERT INTO billing_issues (tenant_id, provider, provider_subscription_id, email, mode, resolve_by)
    VALUES (t, 'stripe', 'sub_233', 'buyer233@x.test', 'live', now() + interval '3 days');
    RAISE EXCEPTION 'FAIL 1: two open issues for one subscription';
  EXCEPTION WHEN unique_violation THEN NULL;
  END;
  RAISE NOTICE 'ok 1 - one open issue per subscription';

  -- 2. the device sees its own open issue, with the invoice link and the deadline
  SELECT * INTO r FROM get_billing_issue('dev-233', 'pk_live_233a');
  IF r.provider IS DISTINCT FROM 'stripe' OR r.plan IS DISTINCT FROM 'pro-monthly'
     OR r.hosted_invoice_url IS DISTINCT FROM 'https://invoice.stripe.com/i/233' OR r.resolve_by IS NULL THEN
    RAISE EXCEPTION 'FAIL 2: get_billing_issue returned %', r;
  END IF;
  RAISE NOTICE 'ok 2 - the device sees its open issue';

  -- 3. another tenant's key sees nothing; a test-mode issue is invisible to a live device
  SELECT count(*) INTO n FROM get_billing_issue('dev-233', 'pk_live_233b');
  IF n <> 0 THEN RAISE EXCEPTION 'FAIL 3a: cross-tenant read'; END IF;
  INSERT INTO billing_issues (tenant_id, provider, provider_subscription_id, email, mode, resolve_by)
  VALUES (t, 'stripe', 'sub_233_test', 'buyer233@x.test', 'test', now() + interval '3 days');
  SELECT count(*) INTO n FROM get_billing_issue('dev-233', 'pk_live_233a');
  IF n <> 1 THEN RAISE EXCEPTION 'FAIL 3b: expected exactly the live issue, got %', n; END IF;
  RAISE NOTICE 'ok 3 - tenant and mode scoped';

  -- 4. resolved → gone for the SDK; resolution needs an outcome, an outcome needs a resolution
  BEGIN
    UPDATE billing_issues SET resolved_at = now() WHERE provider_subscription_id = 'sub_233';
    RAISE EXCEPTION 'FAIL 4a: resolved without an outcome';
  EXCEPTION WHEN check_violation THEN NULL;
  END;
  UPDATE billing_issues SET resolved_at = now(), outcome = 'recovered' WHERE provider_subscription_id = 'sub_233';
  SELECT count(*) INTO n FROM get_billing_issue('dev-233', 'pk_live_233a');
  IF n <> 0 THEN RAISE EXCEPTION 'FAIL 4b: resolved issue still shown'; END IF;
  -- and the next cycle may open a new one for the same subscription
  INSERT INTO billing_issues (tenant_id, provider, provider_subscription_id, email, mode, resolve_by)
  VALUES (t, 'stripe', 'sub_233', 'buyer233@x.test', 'live', now() + interval '3 days');
  RAISE NOTICE 'ok 4 - resolution hides the issue; a new cycle can reopen';

  -- 5. billing_issue is an allowed owner alert kind
  INSERT INTO tenant_alerts (tenant_id, kind, severity, dedupe_key, title, body)
  VALUES (t, 'billing_issue', 'critical', 'sub_233', 'Payment failed', 'x');
  RAISE NOTICE 'ok 5 - billing_issue alert kind allowed';

  -- 6. the hourly dunning job is scheduled (when pg_cron is present)
  IF EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pg_cron') THEN
    SELECT count(*) INTO n FROM cron.job WHERE jobname = 'paycraft_billing_dunning';
    IF n <> 1 THEN RAISE EXCEPTION 'FAIL 6: dunning job not scheduled'; END IF;
  END IF;
  RAISE NOTICE 'ok 6 - dunning job scheduled';
END $$;
