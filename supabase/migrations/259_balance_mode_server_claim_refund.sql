-- 259 — consumable balances: test and live kept apart, a server path by email, refunds, and a lock-down.
--
-- Reported by SoReelX (credit packs, 2026-12-27) and found while fixing it:
--   1. The ledger had no mode: a TEST-mode pack purchase credited the same balance a live one does, so test
--      buys could mint real credits. Rows now carry `mode`; a live reader never sees a test row.
--   2. A server had no way to read or claim a buyer's balance by email (only device-token RPCs existed).
--      entitlement_balance_server_get / _server_claim are that path (service role only; the dashboard's
--      /v1/balances routes put the `balances:read` / `balances:write` key scopes in front of them).
--   3. A refunded pack left its units in place. entitlement_balance_refund writes the negative row.
--   4. entitlement_balance_grant and entitlement_balance_ad_reward were executable by `anon` (they had been
--      revoked from the roles but not from PUBLIC): anyone holding an app's publishable key could credit any
--      balance. Both are now service-role only.
--   5. tenant_products_upsert never wrote grant_sku / daily_earn_cap / ad_reward_quantity /
--      daily_ad_reward_cap: the API answered "updated" and the row kept NULL (SoReelX's packs credited their
--      own sku instead of `soreelx-credits`).
--
-- WHO SEES WHAT. A row's mode is the mode of the purchase (web PSP webhooks pass it) or, for a row a client
-- writes (spend, earn), the caller's `x-paycraft-mode` header. A LIVE caller reads live rows only. A TEST
-- caller (a debug build) reads test AND live rows — store purchases are recorded live whatever the build, and
-- a debug build must still see them — but what it spends is a test row, so it can never draw down live units.
-- The server path is strict: it reads and claims exactly the mode it names.

CREATE OR REPLACE FUNCTION public._paycraft_request_mode()
RETURNS text LANGUAGE sql STABLE SET search_path = public AS $$
  SELECT CASE
    WHEN lower(COALESCE(NULLIF(current_setting('request.headers', true), '')::json ->> 'x-paycraft-mode', '')) = 'test'
    THEN 'test' ELSE 'live' END
$$;

ALTER TABLE public.entitlement_balance_ledger
  ADD COLUMN IF NOT EXISTS mode TEXT NOT NULL DEFAULT 'live' CHECK (mode IN ('live', 'test'));
-- Rows written by the client RPCs name no mode: they take the caller's.
ALTER TABLE public.entitlement_balance_ledger ALTER COLUMN mode SET DEFAULT public._paycraft_request_mode();

-- ── balance of one subject, as the caller (or the named mode) sees it ───────────────────────────────────────
DROP FUNCTION IF EXISTS public.entitlement_balance_of_tenant(uuid, uuid, text);
CREATE OR REPLACE FUNCTION public.entitlement_balance_of_tenant(
  p_tenant_id uuid, p_subject_id uuid, p_sku text, p_mode text DEFAULT NULL
) RETURNS integer LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT COALESCE(SUM(delta), 0)::INT
  FROM entitlement_balance_ledger
  WHERE tenant_id = p_tenant_id AND subject_id = p_subject_id AND sku = p_sku
    AND mode IN ('live', COALESCE(p_mode, public._paycraft_request_mode()));
$$;
REVOKE ALL ON FUNCTION public.entitlement_balance_of_tenant(uuid, uuid, text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.entitlement_balance_of_tenant(uuid, uuid, text, text) TO service_role;

CREATE OR REPLACE FUNCTION public.entitlement_balance_get(p_api_key text, p_subject_id uuid, p_sku text)
RETURNS integer LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO 'public' AS $$
  SELECT COALESCE(SUM(delta), 0)::INT
  FROM entitlement_balance_ledger
  WHERE tenant_id = resolve_tenant(p_api_key)
    AND subject_id = p_subject_id
    AND sku = p_sku
    AND mode IN ('live', public._paycraft_request_mode());
$$;

-- ── grant (webhooks): now says which mode the purchase was made in ───────────────────────────────────────────
DROP FUNCTION IF EXISTS public.entitlement_balance_grant(uuid, uuid, text, integer, text, text);
CREATE OR REPLACE FUNCTION public.entitlement_balance_grant(
  p_tenant_id uuid, p_subject_id uuid, p_sku text, p_quantity integer,
  p_stable_txn_id text, p_idempotency_key text, p_mode text DEFAULT 'live'
) RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  IF p_quantity IS NULL OR p_quantity < 1 THEN
    RAISE EXCEPTION 'grant quantity must be >= 1' USING ERRCODE = 'check_violation';
  END IF;
  IF p_idempotency_key IS NULL OR btrim(p_idempotency_key) = '' THEN
    RAISE EXCEPTION 'idempotency_key is required' USING ERRCODE = 'null_value_not_allowed';
  END IF;
  IF p_mode NOT IN ('live', 'test') THEN
    RAISE EXCEPTION 'mode must be live or test' USING ERRCODE = '22023';
  END IF;
  -- A redelivered webhook hits the unique key and is absorbed; the caller still gets the current balance.
  INSERT INTO entitlement_balance_ledger
    (tenant_id, subject_id, sku, delta, reason, stable_txn_id, idempotency_key, mode)
  VALUES
    (p_tenant_id, p_subject_id, p_sku, p_quantity, 'purchase', p_stable_txn_id, btrim(p_idempotency_key), p_mode)
  ON CONFLICT (tenant_id, idempotency_key) DO NOTHING;
  RETURN public.entitlement_balance_of_tenant(p_tenant_id, p_subject_id, p_sku, p_mode);
END $$;
REVOKE ALL ON FUNCTION public.entitlement_balance_grant(uuid, uuid, text, integer, text, text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.entitlement_balance_grant(uuid, uuid, text, integer, text, text, text) TO service_role;

-- Same hole on the ad-reward credit: the ad-reward edge function (service role) is its only caller.
REVOKE ALL ON FUNCTION public.entitlement_balance_ad_reward(uuid, uuid, text, integer, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.entitlement_balance_ad_reward(uuid, uuid, text, integer, text) TO service_role;

-- ── refund: take back what a purchase credited ───────────────────────────────────────────────────────────────
-- The negative row mirrors the purchase (same subject, sku and mode). If the units were already spent or
-- claimed the balance goes NEGATIVE, on purpose: the app's server reads it and decides what to claw back.
CREATE OR REPLACE FUNCTION public.entitlement_balance_refund(p_tenant_id uuid, p_purchase_key text, p_refund_key text)
RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE v_rows int;
BEGIN
  INSERT INTO entitlement_balance_ledger (tenant_id, subject_id, sku, delta, reason, stable_txn_id, idempotency_key, mode)
  SELECT l.tenant_id, l.subject_id, l.sku, -l.delta, 'refund', l.stable_txn_id, btrim(p_refund_key), l.mode
    FROM entitlement_balance_ledger l
   WHERE l.tenant_id = p_tenant_id AND l.idempotency_key = btrim(p_purchase_key) AND l.reason = 'purchase'
  ON CONFLICT (tenant_id, idempotency_key) DO NOTHING;
  GET DIAGNOSTICS v_rows = ROW_COUNT;
  RETURN v_rows;
END $$;
REVOKE ALL ON FUNCTION public.entitlement_balance_refund(uuid, text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.entitlement_balance_refund(uuid, text, text) TO service_role;

-- ── the app's SERVER: read and claim a buyer's balance by email ───────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.entitlement_balance_server_get(p_tenant_id uuid, p_email text, p_mode text DEFAULT 'live')
RETURNS TABLE (sku text, balance integer) LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT l.sku, SUM(l.delta)::INT
    FROM entitlement_balance_ledger l
   WHERE l.tenant_id = p_tenant_id AND l.mode = p_mode
     AND l.subject_id IN (SELECT i.subject_id FROM entitlement_identities i
                           WHERE i.kind = 'email' AND lower(i.value) = lower(btrim(p_email)))
   GROUP BY l.sku
$$;
REVOKE ALL ON FUNCTION public.entitlement_balance_server_get(uuid, text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.entitlement_balance_server_get(uuid, text, text) TO service_role;

-- Moves units out of PayCraft's ledger exactly once per key. p_quantity NULL = everything available.
-- Answers, never raises, for the cases a caller must branch on:
--   { claimed: N, balance, duplicate: false }                       taken now
--   { claimed: 0, balance, duplicate: true, previously_claimed: N } this key already took N
--   { claimed: 0, balance, insufficient: true }                     asked for more than there is
CREATE OR REPLACE FUNCTION public.entitlement_balance_server_claim(
  p_tenant_id uuid, p_email text, p_sku text, p_quantity integer, p_idempotency_key text, p_mode text DEFAULT 'live'
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_key     text := 'claim:' || btrim(COALESCE(p_idempotency_key, ''));
  v_subject uuid;
  v_balance int;
  v_prev    int;
  v_take    int;
BEGIN
  IF p_mode NOT IN ('live', 'test') THEN RAISE EXCEPTION 'mode must be live or test' USING ERRCODE = '22023'; END IF;
  IF v_key = 'claim:' THEN RAISE EXCEPTION 'idempotency_key is required' USING ERRCODE = '22023'; END IF;
  IF p_quantity IS NOT NULL AND p_quantity < 1 THEN RAISE EXCEPTION 'quantity must be >= 1' USING ERRCODE = '22023'; END IF;

  SELECT i.subject_id INTO v_subject FROM entitlement_identities i
   WHERE i.kind = 'email' AND lower(i.value) = lower(btrim(p_email))
   ORDER BY i.created_at LIMIT 1;
  IF v_subject IS NULL THEN
    RETURN jsonb_build_object('claimed', 0, 'balance', 0, 'duplicate', false);
  END IF;

  -- One claim at a time per buyer + sku + mode: two concurrent claims must not both read the same balance.
  PERFORM pg_advisory_xact_lock(hashtextextended(p_tenant_id::text || ':' || v_subject::text || ':' || p_sku || ':' || p_mode, 0));

  SELECT -l.delta INTO v_prev FROM entitlement_balance_ledger l
   WHERE l.tenant_id = p_tenant_id AND l.idempotency_key = v_key;
  SELECT COALESCE(SUM(l.delta), 0)::INT INTO v_balance FROM entitlement_balance_ledger l
   WHERE l.tenant_id = p_tenant_id AND l.subject_id = v_subject AND l.sku = p_sku AND l.mode = p_mode;

  IF v_prev IS NOT NULL THEN
    RETURN jsonb_build_object('claimed', 0, 'balance', v_balance, 'duplicate', true, 'previously_claimed', v_prev);
  END IF;
  v_take := COALESCE(p_quantity, GREATEST(v_balance, 0));
  IF v_take < 1 THEN
    RETURN jsonb_build_object('claimed', 0, 'balance', v_balance, 'duplicate', false);
  END IF;
  IF v_take > v_balance THEN
    RETURN jsonb_build_object('claimed', 0, 'balance', v_balance, 'duplicate', false, 'insufficient', true);
  END IF;

  INSERT INTO entitlement_balance_ledger (tenant_id, subject_id, sku, delta, reason, stable_txn_id, idempotency_key, mode)
  VALUES (p_tenant_id, v_subject, p_sku, -v_take, 'spend', NULL, v_key, p_mode);
  RETURN jsonb_build_object('claimed', v_take, 'balance', v_balance - v_take, 'duplicate', false);
END $$;
REVOKE ALL ON FUNCTION public.entitlement_balance_server_claim(uuid, text, text, integer, text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.entitlement_balance_server_claim(uuid, text, text, integer, text, text) TO service_role;

-- ── key scopes ────────────────────────────────────────────────────────────────────────────────────────────────
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'tenant_api_keys_scopes_known') THEN
    ALTER TABLE tenant_api_keys DROP CONSTRAINT tenant_api_keys_scopes_known;
  END IF;
  ALTER TABLE tenant_api_keys ADD CONSTRAINT tenant_api_keys_scopes_known CHECK (
    scopes <@ ARRAY[
      'providers:read', 'products:read', 'products:sync', 'readiness:read', 'tenant:read',
      'subscribers:read', 'coupons:read', 'paywall:read', 'audit:read', 'webhooks:read',
      'products:write', 'paywall:write', 'providers:write', 'apps:read', 'apps:provision',
      'keys:rotate', 'apps:write', 'onboarding:read', 'onboarding:write',
      'allowance:refund',
      'analytics:write',
      'subscribers:write',
      'security:read', 'security:write',
      -- added by 259
      'balances:read', 'balances:write'
    ]::TEXT[]
  );
END $$;

-- ── product save: the four consumable columns it never wrote ─────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public._tenant_products_upsert_core(p_row jsonb)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $fn$
DECLARE
  v_id    uuid;
  v_type  product_type;
  v_grant int;
  v_duration int;
BEGIN
  v_type  := (p_row->>'type')::product_type;
  v_grant := NULLIF(p_row->>'grant_quantity','')::int;
  v_duration := NULLIF(p_row->>'access_duration_hours','')::int;

  -- Reject, never ignore (158): a dropped grant ships a product that sells and credits nothing.
  IF v_type = 'consumable' AND (v_grant IS NULL OR v_grant < 1) THEN
    RAISE EXCEPTION 'grant_quantity is required for a consumable product and must be >= 1'
      USING ERRCODE = 'check_violation';
  END IF;
  IF v_type <> 'consumable' AND v_grant IS NOT NULL THEN
    RAISE EXCEPTION 'grant_quantity is only valid for a consumable product (got type=%)', v_type
      USING ERRCODE = 'check_violation';
  END IF;

  -- Timed-access rule (247) — reject with a reason, never silently drop (a dropped duration grants lifetime).
  IF v_duration IS NOT NULL AND (v_type <> 'one_time' OR v_duration < 1) THEN
    RAISE EXCEPTION 'access_duration_hours is only valid on a one_time product and must be >= 1 (got type=%, hours=%)', v_type, v_duration
      USING ERRCODE = 'check_violation';
  END IF;

  INSERT INTO tenant_products AS tp (
    id, tenant_id, sku, type, display_name, store_description,
    trial_enabled, trial_duration_days, trial_per_platform, attaches_to_product_id, interval,
    base_price_cents, base_currency, display_order, active,
    pricing_mode, global_price_cents, global_currency,
    discount_percent, discount_ends_at,
    play_product_id, app_store_product_id,
    grant_quantity, access_duration_hours,
    grant_sku, daily_earn_cap, ad_reward_quantity, daily_ad_reward_cap
  )
  VALUES (
    COALESCE(NULLIF(p_row->>'id','')::uuid, gen_random_uuid()),
    (p_row->>'tenant_id')::uuid,
    p_row->>'sku',
    v_type,
    p_row->>'display_name',
    NULLIF(p_row->>'store_description', ''),
    COALESCE((p_row->>'trial_enabled')::boolean, true),
    NULLIF(p_row->>'trial_duration_days','')::int,
    NULLIF(p_row->>'trial_per_platform','')::jsonb,
    NULLIF(p_row->>'attaches_to_product_id','')::uuid,
    NULLIF(p_row->>'interval',''),
    COALESCE((p_row->>'base_price_cents')::int, 0),
    COALESCE(p_row->>'base_currency', 'USD'),
    COALESCE((p_row->>'display_order')::int, 0),
    COALESCE((p_row->>'active')::boolean, true),
    COALESCE((p_row->>'pricing_mode')::pricing_mode, 'auto'::pricing_mode),
    NULLIF(p_row->>'global_price_cents','')::int,
    NULLIF(p_row->>'global_currency',''),
    NULLIF(p_row->>'discount_percent','')::int,
    NULLIF(p_row->>'discount_ends_at','')::timestamptz,
    NULLIF(p_row->>'play_product_id',''),
    NULLIF(p_row->>'app_store_product_id',''),
    v_grant, v_duration,
    NULLIF(btrim(p_row->>'grant_sku'), ''),
    NULLIF(p_row->>'daily_earn_cap','')::int,
    NULLIF(p_row->>'ad_reward_quantity','')::int,
    NULLIF(p_row->>'daily_ad_reward_cap','')::int
  )
  -- The natural key, per 058. `id` is intentionally absent from the SET list below.
  ON CONFLICT (tenant_id, sku) DO UPDATE
    SET type                   = EXCLUDED.type,
        display_name           = EXCLUDED.display_name,
        store_description      = EXCLUDED.store_description,
        trial_enabled          = EXCLUDED.trial_enabled,
        trial_duration_days    = EXCLUDED.trial_duration_days,
        trial_per_platform     = EXCLUDED.trial_per_platform,
        attaches_to_product_id = EXCLUDED.attaches_to_product_id,
        interval               = EXCLUDED.interval,
        base_price_cents       = EXCLUDED.base_price_cents,
        base_currency          = EXCLUDED.base_currency,
        display_order          = EXCLUDED.display_order,
        active                 = EXCLUDED.active,
        pricing_mode           = EXCLUDED.pricing_mode,
        global_price_cents     = EXCLUDED.global_price_cents,
        global_currency        = EXCLUDED.global_currency,
        discount_percent       = EXCLUDED.discount_percent,
        discount_ends_at       = EXCLUDED.discount_ends_at,
        play_product_id        = EXCLUDED.play_product_id,
        app_store_product_id   = EXCLUDED.app_store_product_id,
        grant_quantity         = EXCLUDED.grant_quantity,
        access_duration_hours  = EXCLUDED.access_duration_hours,
        grant_sku              = EXCLUDED.grant_sku,
        daily_earn_cap         = EXCLUDED.daily_earn_cap,
        ad_reward_quantity     = EXCLUDED.ad_reward_quantity,
        daily_ad_reward_cap    = EXCLUDED.daily_ad_reward_cap,
        updated_at             = now()
  RETURNING tp.id INTO v_id;
  RETURN v_id;
END $fn$;

REVOKE EXECUTE ON FUNCTION public._tenant_products_upsert_core(jsonb) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public._tenant_products_upsert_core(jsonb) FROM anon;
REVOKE EXECUTE ON FUNCTION public._tenant_products_upsert_core(jsonb) FROM authenticated;
