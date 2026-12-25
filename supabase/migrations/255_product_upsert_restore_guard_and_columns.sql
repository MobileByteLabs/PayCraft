-- 255 — tenant_products_upsert: put back what 247 dropped, and its ownership guard.
--
-- 247 (timed passes) re-created tenant_products_upsert as one function to add access_duration_hours. Doing so
-- it replaced 171's guarded wrapper + full-column core with a body that
--   1. had NO ownership check — any signed-in dashboard user could create or rewrite a product in any app;
--   2. conflicted on (id) instead of the natural key (tenant_id, sku);
--   3. left ten columns off the write path again (trial_enabled, trial_per_platform, store_description,
--      pricing_mode, global price, discount, store ids), so the API answered `updated: ["trial_enabled"]`
--      while the row kept its old value — the exact defect 171 was written to end.
-- Found 2026-12-26: switching the trial off on a Rs 1 test plan reported success and changed nothing.
-- This restores 171's two functions verbatim and adds the one thing 247 was for.
-- RULE: this function is extended by editing the CORE's column lists (three places), never by re-creating
-- the wrapper with a body of its own.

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
    grant_quantity, access_duration_hours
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
    v_grant, v_duration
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
        updated_at             = now()
  RETURNING tp.id INTO v_id;
  RETURN v_id;
END $fn$;

REVOKE EXECUTE ON FUNCTION public._tenant_products_upsert_core(jsonb) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public._tenant_products_upsert_core(jsonb) FROM anon;
REVOKE EXECUTE ON FUNCTION public._tenant_products_upsert_core(jsonb) FROM authenticated;

CREATE OR REPLACE FUNCTION public.tenant_products_upsert(p_row jsonb)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $fn$
BEGIN
  IF auth.uid() IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM tenant_admins
     WHERE tenant_id = (p_row->>'tenant_id')::uuid AND user_id = auth.uid()
  ) THEN RAISE EXCEPTION 'forbidden'; END IF;
  RETURN public._tenant_products_upsert_core(p_row);
END $fn$;

REVOKE EXECUTE ON FUNCTION public.tenant_products_upsert(jsonb) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.tenant_products_upsert(jsonb) FROM anon;
GRANT EXECUTE ON FUNCTION public.tenant_products_upsert(jsonb) TO authenticated, service_role;
