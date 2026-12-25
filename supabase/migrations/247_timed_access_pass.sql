-- 247 — Timed access passes ("day pass"): a one-time purchase that grants premium for a fixed window.
--
-- THE GAP THIS CLOSES
-- -------------------
-- The catalogue could express "subscription" (renews on an interval), "lifetime" (premium forever) and
-- "consumable" (grants N units), but NOT "buy once, premium for 24 hours, then it lapses". A day pass,
-- a weekend pass, a 48-hour unlock — the whole class of non-renewing timed access — had no schema. The
-- /idea-paycraft agent could propose a one_time product but it would grant LIFETIME premium, because a
-- one_time with no duration is a lifetime grant (period_end = now()+100y). This adds the missing
-- dimension: a one_time product may carry `access_duration_hours`, and a purchase then grants premium
-- for exactly that window.
--
-- WHY period_end, NOT a new table
-- -------------------------------
-- Premium is already `subscriptions.current_period_end > now()` (subscription-period.ts B1). A timed
-- pass is therefore just a subscription row whose period_end is now()+duration and which never renews.
-- The SDK, every premium gate, and the billing-issue/expiry machinery all work UNCHANGED — a pass
-- simply lapses when its period_end passes, exactly like a cancelled subscription reaching term. Nothing
-- new to teach the client.
--
-- STACKING
-- --------
-- Buying a second pass before the first lapses must EXTEND, not reset. paycraft_timed_period_end() grows
-- from GREATEST(now, existing_period_end), so two 24h passes = 48h. The grant paths pass the buyer's
-- current period_end as p_existing.
--
-- SCOPE (honest): the grant override wires the PSP webhook lane (subscription-handler.ts — Stripe,
-- Razorpay, Cashfree, PayPal, Paddle, Lemonsqueezy, Paystack, BTCPay, Midtrans, Flutterwave) and this
-- canonical helper for SQL callers. UPI-direct and native-store (Play / App Store) timed passes are a
-- declared follow-on — a store one-time purchase carries no store-side expiry, so its timed grant needs
-- its own mapping. Until then, access_duration_hours is accepted and synced, and the PSP lanes honor it.

-- ── 1. the column ─────────────────────────────────────────────────────────────────────────────────
ALTER TABLE public.tenant_products
  ADD COLUMN IF NOT EXISTS access_duration_hours INT;

COMMENT ON COLUMN public.tenant_products.access_duration_hours IS
  'Non-null on a one_time product = a TIMED access pass: a purchase grants premium for this many hours '
  '(stacking extends from the buyer''s current period end). NULL on a one_time = lifetime grant. Invalid '
  'on any other type.';

-- ── 2. the rule (backstop constraint) — timed access is a one_time concept only ─────────────────────
-- A subscription has an interval; a lifetime is forever; a consumable grants units. None of them carry a
-- timed-access window, so the column is only meaningful on one_time, and must be >= 1 hour when present.
DO $$ BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'tenant_products_access_duration_one_time_only'
  ) THEN
    ALTER TABLE public.tenant_products
      ADD CONSTRAINT tenant_products_access_duration_one_time_only
      CHECK (
        access_duration_hours IS NULL
        OR (type = 'one_time' AND access_duration_hours >= 1)
      );
  END IF;
END $$;

-- ── 3. canonical timed period_end — the ONE place the window is computed ─────────────────────────────
-- Used by every grant path so two lanes can never disagree about what "24 hours" means. Stacks from the
-- later of now and the buyer's existing period_end.
CREATE OR REPLACE FUNCTION paycraft_timed_period_end(
  p_hours INT,
  p_from TIMESTAMPTZ DEFAULT now(),
  p_existing TIMESTAMPTZ DEFAULT NULL
)
RETURNS TIMESTAMPTZ
LANGUAGE sql IMMUTABLE AS $$
  SELECT GREATEST(p_from, COALESCE(p_existing, p_from)) + make_interval(hours => p_hours);
$$;

COMMENT ON FUNCTION paycraft_timed_period_end(INT, TIMESTAMPTZ, TIMESTAMPTZ) IS
  'The period_end a timed access pass grants: GREATEST(now, existing_period_end) + hours. Stacking extends '
  'rather than resets. The single source of truth for timed-pass windows across every grant lane.';

-- ── 4. the write path — tenant_products_upsert must persist access_duration_hours ───────────────────
-- 158 is the pattern: the upsert carries an explicit column list, so an unread field is SILENTLY DROPPED
-- (product saves, reports success, grants lifetime instead of 24h). Read it, validate it, persist it.
CREATE OR REPLACE FUNCTION tenant_products_upsert(p_row JSONB)
RETURNS UUID
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_id       UUID;
  v_type     product_type;
  v_grant    INT;
  v_duration INT;
BEGIN
  v_type     := (p_row->>'type')::product_type;
  v_grant    := NULLIF(p_row->>'grant_quantity','')::INT;
  v_duration := NULLIF(p_row->>'access_duration_hours','')::INT;

  -- Consumable rule (158) — unchanged.
  IF v_type = 'consumable' AND (v_grant IS NULL OR v_grant < 1) THEN
    RAISE EXCEPTION 'grant_quantity is required for a consumable product and must be >= 1'
      USING ERRCODE = 'check_violation';
  END IF;
  IF v_type <> 'consumable' AND v_grant IS NOT NULL THEN
    RAISE EXCEPTION 'grant_quantity is only valid for a consumable product (got type=%)', v_type
      USING ERRCODE = 'check_violation';
  END IF;

  -- Timed-access rule — reject with a reason, never silently drop (a dropped duration grants lifetime).
  IF v_duration IS NOT NULL AND (v_type <> 'one_time' OR v_duration < 1) THEN
    RAISE EXCEPTION 'access_duration_hours is only valid on a one_time product and must be >= 1 (got type=%, hours=%)', v_type, v_duration
      USING ERRCODE = 'check_violation';
  END IF;

  INSERT INTO tenant_products (
    id, tenant_id, sku, type, display_name,
    trial_duration_days, attaches_to_product_id, interval,
    base_price_cents, base_currency, display_order, active,
    grant_quantity, access_duration_hours
  )
  VALUES (
    COALESCE(NULLIF(p_row->>'id','')::UUID, gen_random_uuid()),
    (p_row->>'tenant_id')::UUID,
    p_row->>'sku',
    v_type,
    p_row->>'display_name',
    NULLIF(p_row->>'trial_duration_days','')::INT,
    NULLIF(p_row->>'attaches_to_product_id','')::UUID,
    NULLIF(p_row->>'interval',''),
    COALESCE((p_row->>'base_price_cents')::INT, 0),
    COALESCE(p_row->>'base_currency', 'USD'),
    COALESCE((p_row->>'display_order')::INT, 0),
    COALESCE((p_row->>'active')::BOOLEAN, true),
    v_grant, v_duration
  )
  ON CONFLICT (id) DO UPDATE
    SET sku                    = EXCLUDED.sku,
        type                   = EXCLUDED.type,
        display_name           = EXCLUDED.display_name,
        trial_duration_days    = EXCLUDED.trial_duration_days,
        attaches_to_product_id = EXCLUDED.attaches_to_product_id,
        interval               = EXCLUDED.interval,
        base_price_cents       = EXCLUDED.base_price_cents,
        base_currency          = EXCLUDED.base_currency,
        display_order          = EXCLUDED.display_order,
        active                 = EXCLUDED.active,
        grant_quantity         = EXCLUDED.grant_quantity,
        access_duration_hours  = EXCLUDED.access_duration_hours,
        updated_at             = now()
  RETURNING id INTO v_id;
  RETURN v_id;
END;
$$;
