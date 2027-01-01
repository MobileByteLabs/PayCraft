-- Migration 261 — credit packs: partial refunds and disputes.
--
-- 259 took a pack's units back only on a FULL refund. A partial refund left every unit with the buyer, and a
-- dispute (chargeback) — money pulled back by the bank — took nothing at all.
--
--   partial refund   units back in proportion to the money refunded so far, rounded DOWN (the buyer keeps a
--                    unit they only part-paid for back). Cumulative: a second partial refund takes only the
--                    difference, and a full refund after a partial one takes the rest.
--   dispute opened   every unit still credited for that purchase is taken back while the money is held.
--   dispute won      exactly what that dispute took is given back.
--
-- As in 259, a balance may go negative when the units were already spent or claimed: the app's server reads
-- it (GET /v1/balances) and decides what to claw back.
--
-- Every row a purchase's reversal writes carries the purchase's stable_txn_id, so "how much has been taken
-- back so far" is one SUM — no second table, no counter to drift. Reasons stay inside the ledger's existing
-- CHECK: a reversal is 'refund', a dispute won is an 'adjustment'.

-- Units taken back for [p_purchase_key] so that the total reversed equals floor(units * p_num / p_den).
-- Returns the units this call took (0 = nothing more to take, not a pack PayCraft credited, or a replay).
CREATE OR REPLACE FUNCTION public.entitlement_balance_reverse(
  p_tenant_id uuid, p_purchase_key text, p_reverse_key text, p_num bigint, p_den bigint
) RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  p entitlement_balance_ledger%ROWTYPE;
  v_target int;
  v_done int;
  v_take int;
BEGIN
  IF p_den IS NULL OR p_den <= 0 OR p_num IS NULL OR p_num <= 0 THEN RETURN 0; END IF;
  SELECT * INTO p FROM entitlement_balance_ledger
   WHERE tenant_id = p_tenant_id AND idempotency_key = btrim(p_purchase_key) AND reason = 'purchase'
   FOR UPDATE;
  IF NOT FOUND THEN RETURN 0; END IF;
  IF EXISTS (SELECT 1 FROM entitlement_balance_ledger
              WHERE tenant_id = p_tenant_id AND idempotency_key = btrim(p_reverse_key)) THEN
    RETURN 0;
  END IF;
  v_target := floor(p.delta::numeric * LEAST(p_num, p_den) / p_den)::int;
  SELECT COALESCE(-SUM(delta), 0)::int INTO v_done FROM entitlement_balance_ledger
   WHERE tenant_id = p_tenant_id AND subject_id = p.subject_id AND sku = p.sku AND mode = p.mode
     AND stable_txn_id = p.stable_txn_id AND id <> p.id AND reason IN ('refund', 'adjustment');
  v_take := v_target - v_done;
  IF v_take <= 0 THEN RETURN 0; END IF;
  INSERT INTO entitlement_balance_ledger (tenant_id, subject_id, sku, delta, reason, stable_txn_id, idempotency_key, mode)
  VALUES (p.tenant_id, p.subject_id, p.sku, -v_take, 'refund', p.stable_txn_id, btrim(p_reverse_key), p.mode);
  RETURN v_take;
END $$;

-- A dispute the seller WON: give back exactly what [p_dispute_key] took. Returns the units restored.
CREATE OR REPLACE FUNCTION public.entitlement_balance_dispute_won(
  p_tenant_id uuid, p_dispute_key text, p_won_key text
) RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE v_units int;
BEGIN
  INSERT INTO entitlement_balance_ledger (tenant_id, subject_id, sku, delta, reason, stable_txn_id, idempotency_key, mode)
  SELECT l.tenant_id, l.subject_id, l.sku, -l.delta, 'adjustment', l.stable_txn_id, btrim(p_won_key), l.mode
    FROM entitlement_balance_ledger l
   WHERE l.tenant_id = p_tenant_id AND l.idempotency_key = btrim(p_dispute_key) AND l.reason = 'refund' AND l.delta < 0
  ON CONFLICT (tenant_id, idempotency_key) DO NOTHING
  RETURNING delta INTO v_units;
  RETURN COALESCE(v_units, 0);
END $$;

REVOKE ALL ON FUNCTION public.entitlement_balance_reverse(uuid, text, text, bigint, bigint) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.entitlement_balance_dispute_won(uuid, text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.entitlement_balance_reverse(uuid, text, text, bigint, bigint) TO service_role;
GRANT EXECUTE ON FUNCTION public.entitlement_balance_dispute_won(uuid, text, text) TO service_role;
