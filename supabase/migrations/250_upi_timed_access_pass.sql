-- 250_upi_timed_access_pass.sql
--
-- Day-pass across the UPI-direct lane. Migration 247 gave timed one_time products an
-- access_duration_hours window and the canonical paycraft_timed_period_end() helper, and the web-PSP
-- chokepoint (subscription-handler.ts) honours it for all 10 PSP lanes. The UPI-direct path
-- (upi_payment_intent_mark_paid, migration 062) computed current_period_end from a CASE that had no
-- one_time arm, so a timed day-pass bought over UPI fell through to the ELSE (+1 month) — the wrong window.
--
-- This re-defines the RPC so a timed one_time grants exactly its access_duration_hours, STACKING from the
-- buyer's existing period_end (the same rule every other lane uses), via the one canonical helper. Every
-- other product type is unchanged. CREATE OR REPLACE preserves the existing grants; re-stated for clarity.

CREATE OR REPLACE FUNCTION public.upi_payment_intent_mark_paid(
  p_intent_id            UUID,
  p_bank_transaction_id  TEXT DEFAULT NULL,
  p_notes                TEXT DEFAULT NULL,
  p_customer_email       TEXT DEFAULT NULL
)
RETURNS TABLE (
  intent_id       UUID,
  subscription_id UUID,
  product_sku     TEXT
)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_intent             upi_payment_intents%ROWTYPE;
  v_product            tenant_products%ROWTYPE;
  v_sub_id             UUID;
  v_email              TEXT;
  v_period_end         TIMESTAMPTZ;
  v_existing_period_end TIMESTAMPTZ;
BEGIN
  SELECT * INTO v_intent FROM upi_payment_intents WHERE id = p_intent_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'intent not found'; END IF;

  IF NOT EXISTS (
    SELECT 1 FROM tenant_admins
    WHERE tenant_id = v_intent.tenant_id AND user_id = auth.uid()
  ) THEN RAISE EXCEPTION 'forbidden'; END IF;

  IF v_intent.status = 'paid' THEN
    RAISE EXCEPTION 'intent already marked paid';
  END IF;

  SELECT * INTO v_product FROM tenant_products WHERE id = v_intent.product_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'product missing'; END IF;

  v_email := COALESCE(p_customer_email, v_intent.customer_email);
  IF v_email IS NULL OR v_email = '' THEN
    RAISE EXCEPTION 'customer_email required — supply via the dashboard form or the intent itself';
  END IF;

  -- The buyer's current window, so a timed pass bought before the last one lapses EXTENDS rather than resets.
  SELECT current_period_end INTO v_existing_period_end
  FROM subscriptions WHERE user_email = v_email AND tenant_id = v_intent.tenant_id;

  -- Compute period_end based on product type/interval. A timed one_time grants exactly its
  -- access_duration_hours, stacked, through the canonical helper — the one place a window is computed.
  -- Lifetime/plain one-time get a far-future / +1-month date; subscriptions get +1 cycle; trial uses days.
  v_period_end := CASE
    WHEN v_product.type = 'one_time' AND v_product.access_duration_hours IS NOT NULL
      THEN paycraft_timed_period_end(v_product.access_duration_hours, NOW(), v_existing_period_end)
    WHEN v_product.type = 'lifetime' THEN NOW() + INTERVAL '100 years'
    WHEN v_product.type = 'trial'
      THEN NOW() + (COALESCE(v_product.trial_duration_days, 7) || ' days')::INTERVAL
    WHEN v_product.interval = 'month' THEN NOW() + INTERVAL '1 month'
    WHEN v_product.interval = 'quarter' THEN NOW() + INTERVAL '3 months'
    WHEN v_product.interval = 'semiannual' THEN NOW() + INTERVAL '6 months'
    WHEN v_product.interval = 'year' THEN NOW() + INTERVAL '1 year'
    ELSE NOW() + INTERVAL '1 month'
  END;

  -- Insert / upsert the subscription row. Uses email+provider as the
  -- natural key the SDK expects (mirrors handle_subscription_event from
  -- the webhook flow).
  INSERT INTO subscriptions (
    user_email, provider, status, plan, mode,
    current_period_end, customer_id, subscription_id, tenant_id
  ) VALUES (
    v_email, 'direct_upi', 'active', v_product.sku, 'live',
    v_period_end,
    v_intent.vpa,                                 -- customer_id slot — the VPA
    'upi-intent-' || v_intent.id::TEXT,           -- synthetic subscription_id
    v_intent.tenant_id
  )
  ON CONFLICT (user_email, tenant_id) DO UPDATE
    SET status = EXCLUDED.status,
        plan = EXCLUDED.plan,
        current_period_end = EXCLUDED.current_period_end,
        provider = EXCLUDED.provider,
        updated_at = NOW()
  RETURNING id INTO v_sub_id;

  UPDATE upi_payment_intents
  SET status = 'paid',
      paid_at = NOW(),
      bank_transaction_id = p_bank_transaction_id,
      notes = p_notes,
      customer_email = COALESCE(customer_email, p_customer_email),
      subscription_id = v_sub_id
  WHERE id = p_intent_id;

  RETURN QUERY SELECT p_intent_id, v_sub_id, v_product.sku;
END;
$$;
GRANT EXECUTE ON FUNCTION public.upi_payment_intent_mark_paid(uuid, text, text, text) TO authenticated;
