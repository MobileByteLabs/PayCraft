-- Assertions for migration 243 (alert_channel_health — the meta-alert source: an app whose owner alerts are
-- all failing to deliver to external channels). Run:
--   docker exec -i supabase_db_PayCraft psql -U postgres -d postgres -v ON_ERROR_STOP=1 < supabase/tests/243_alert_channel_health_test.sql
-- RED before 243 (function does not exist / 'channel_health' kind rejected by tenant_alerts_shape); GREEN after.
BEGIN;
DO $$
DECLARE
  ta UUID; tb UUID; tc UUID; td UUID; te UUID;
  a1 UUID; a2 UUID; b1 UUID; b2 UUID; c1 UUID; d1 UUID; d2 UUID; e1 UUID; e2 UUID; old1 UUID;
  n INT; rec RECORD;
  WIN INT := 360;   -- alerts_channel_health_window_min default
  MINA INT := 2;    -- alerts_channel_health_min_alerts default
BEGIN
  INSERT INTO tenants (name, owner_email, api_key_test, api_key_live, webhook_secret_test, webhook_secret_live)
    VALUES ('ch-243-a','a243@test.local','pk_test_'||gen_random_uuid(),'pk_live_'||gen_random_uuid(),'w','w') RETURNING id INTO ta;
  INSERT INTO tenants (name, owner_email, api_key_test, api_key_live, webhook_secret_test, webhook_secret_live)
    VALUES ('ch-243-b','b243@test.local','pk_test_'||gen_random_uuid(),'pk_live_'||gen_random_uuid(),'w','w') RETURNING id INTO tb;
  INSERT INTO tenants (name, owner_email, api_key_test, api_key_live, webhook_secret_test, webhook_secret_live)
    VALUES ('ch-243-c','c243@test.local','pk_test_'||gen_random_uuid(),'pk_live_'||gen_random_uuid(),'w','w') RETURNING id INTO tc;
  INSERT INTO tenants (name, owner_email, api_key_test, api_key_live, webhook_secret_test, webhook_secret_live)
    VALUES ('ch-243-d','d243@test.local','pk_test_'||gen_random_uuid(),'pk_live_'||gen_random_uuid(),'w','w') RETURNING id INTO td;
  INSERT INTO tenants (name, owner_email, api_key_test, api_key_live, webhook_secret_test, webhook_secret_live)
    VALUES ('ch-243-e','e243@test.local','pk_test_'||gen_random_uuid(),'pk_live_'||gen_random_uuid(),'w','w') RETURNING id INTO te;

  -- A: 2 in-window alerts, every external delivery failed, none sent (+ an inbox 'sent', ignored) → RETURNED.
  INSERT INTO tenant_alerts (tenant_id, kind, severity, dedupe_key, title, created_at)
    VALUES (ta,'failure_rate_spike','critical','a-k1','t', now()-interval '1 hour') RETURNING id INTO a1;
  INSERT INTO tenant_alerts (tenant_id, kind, severity, dedupe_key, title, created_at)
    VALUES (ta,'failure_rate_spike','critical','a-k2','t', now()-interval '2 hour') RETURNING id INTO a2;
  INSERT INTO alert_deliveries (alert_id, channel, status, attempts) VALUES
    (a1,'slack','failed',8),(a1,'email','failed',8),(a1,'inbox','sent',1),(a2,'slack','failed',8);
  -- an OLD failed delivery outside the window must NOT inflate A's counts.
  INSERT INTO tenant_alerts (tenant_id, kind, severity, dedupe_key, title, created_at)
    VALUES (ta,'failure_rate_spike','critical','a-old','t', now()-interval '20 hour') RETURNING id INTO old1;
  INSERT INTO alert_deliveries (alert_id, channel, status, attempts) VALUES (old1,'slack','failed',8);

  -- B: 2 alerts but one external delivery got through ('sent') → NOT returned.
  INSERT INTO tenant_alerts (tenant_id, kind, severity, dedupe_key, title, created_at)
    VALUES (tb,'failure_rate_spike','critical','b-k1','t', now()-interval '1 hour') RETURNING id INTO b1;
  INSERT INTO tenant_alerts (tenant_id, kind, severity, dedupe_key, title, created_at)
    VALUES (tb,'failure_rate_spike','critical','b-k2','t', now()-interval '2 hour') RETURNING id INTO b2;
  INSERT INTO alert_deliveries (alert_id, channel, status, attempts) VALUES (b1,'slack','failed',8),(b2,'email','sent',1);

  -- C: only 1 alert (below MINA) → NOT returned.
  INSERT INTO tenant_alerts (tenant_id, kind, severity, dedupe_key, title, created_at)
    VALUES (tc,'failure_rate_spike','critical','c-k1','t', now()-interval '1 hour') RETURNING id INTO c1;
  INSERT INTO alert_deliveries (alert_id, channel, status, attempts) VALUES (c1,'slack','failed',8);

  -- D: 2 alerts but only inbox deliveries → NOT returned (no external delivery, nothing to be blind about).
  INSERT INTO tenant_alerts (tenant_id, kind, severity, dedupe_key, title, created_at)
    VALUES (td,'failure_rate_spike','critical','d-k1','t', now()-interval '1 hour') RETURNING id INTO d1;
  INSERT INTO tenant_alerts (tenant_id, kind, severity, dedupe_key, title, created_at)
    VALUES (td,'failure_rate_spike','critical','d-k2','t', now()-interval '2 hour') RETURNING id INTO d2;
  INSERT INTO alert_deliveries (alert_id, channel, status, attempts) VALUES (d1,'inbox','sent',1),(d2,'inbox','sent',1);

  -- E: 2 alerts but they ARE 'channel_health' → NOT returned (the kind is excluded; no feedback loop).
  INSERT INTO tenant_alerts (tenant_id, kind, severity, dedupe_key, title, created_at)
    VALUES (te,'channel_health','critical','e-k1','t', now()-interval '1 hour') RETURNING id INTO e1;
  INSERT INTO tenant_alerts (tenant_id, kind, severity, dedupe_key, title, created_at)
    VALUES (te,'channel_health','critical','e-k2','t', now()-interval '2 hour') RETURNING id INTO e2;
  INSERT INTO alert_deliveries (alert_id, channel, status, attempts) VALUES (e1,'slack','failed',8),(e2,'email','failed',8);

  -- 1. Exactly tenant A is returned, with window-only counts and the failing channels.
  SELECT count(*) INTO n FROM alert_channel_health(now(), WIN, MINA);
  IF n <> 1 THEN RAISE EXCEPTION 'FAIL: expected 1 tenant, got %', n; END IF;
  SELECT * INTO rec FROM alert_channel_health(now(), WIN, MINA);
  IF rec.tenant_id <> ta THEN RAISE EXCEPTION 'FAIL: wrong tenant %', rec.tenant_id; END IF;
  IF rec.alerts <> 2 THEN RAISE EXCEPTION 'FAIL: expected 2 in-window alerts (a-old excluded), got %', rec.alerts; END IF;
  IF rec.failed_deliveries <> 3 THEN RAISE EXCEPTION 'FAIL: expected 3 failed external deliveries, got %', rec.failed_deliveries; END IF;
  IF NOT (rec.channels @> ARRAY['email','slack'] AND array_length(rec.channels,1) = 2) THEN
    RAISE EXCEPTION 'FAIL: channels %, expected {email,slack}', rec.channels; END IF;

  -- 2. B, C, D, E are never returned.
  IF EXISTS (SELECT 1 FROM alert_channel_health(now(), WIN, MINA) WHERE tenant_id IN (tb,tc,td,te)) THEN
    RAISE EXCEPTION 'FAIL: a disqualified tenant was returned'; END IF;

  -- 3. min_alerts is honoured: raising it to 3 drops A (it has 2).
  IF EXISTS (SELECT 1 FROM alert_channel_health(now(), WIN, 3)) THEN
    RAISE EXCEPTION 'FAIL: min_alerts=3 should return nobody'; END IF;

  RAISE NOTICE 'OK 243 alert_channel_health';
END $$;
ROLLBACK;
