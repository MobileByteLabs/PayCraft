-- Migration 261: a pack's units follow the money — partial refunds, disputes, and a dispute won.
-- Run: psql -f supabase/tests/261_pack_partial_refund_dispute_test.sql (rolls back).
BEGIN;
DO $$
DECLARE t uuid; s uuid;
BEGIN
  SELECT tenant_id, subject_id INTO t, s FROM entitlement_balance_ledger LIMIT 1;
  IF t IS NULL THEN RAISE NOTICE 'SKIP: no ledger row to borrow a tenant and subject from'; RETURN; END IF;
  INSERT INTO entitlement_balance_ledger (tenant_id, subject_id, sku, delta, reason, stable_txn_id, idempotency_key, mode)
  VALUES (t, s, 'zz-probe', 50, 'purchase', 'zzpay1', 'zz:zzpay1', 'test');
  ASSERT entitlement_balance_reverse(t, 'zz:zzpay1', 'zz:refund:zzpay1:30', 30, 100) = 15, '30% refunded takes 15 of 50';
  ASSERT entitlement_balance_reverse(t, 'zz:zzpay1', 'zz:refund:zzpay1:30', 30, 100) = 0, 'a redelivered refund takes nothing';
  ASSERT entitlement_balance_reverse(t, 'zz:zzpay1', 'zz:refund:zzpay1:60', 60, 100) = 15, 'a second partial refund takes only the difference';
  ASSERT entitlement_balance_reverse(t, 'zz:zzpay1', 'zz:dispute:dp1', 1, 1) = 20, 'a dispute holds every unit still credited';
  ASSERT entitlement_balance_dispute_won(t, 'zz:dispute:dp1', 'zz:dispute_won:dp1') = 20, 'a dispute won returns what it took';
  ASSERT entitlement_balance_dispute_won(t, 'zz:dispute:dp1', 'zz:dispute_won:dp1') = 0, 'a redelivered win returns nothing';
  ASSERT entitlement_balance_reverse(t, 'zz:zzpay1', 'zz:refund:zzpay1:100', 100, 100) = 20, 'a full refund takes the rest';
  ASSERT (SELECT SUM(delta) FROM entitlement_balance_ledger WHERE tenant_id = t AND sku = 'zz-probe') = 0, 'nothing is left';
  ASSERT entitlement_balance_reverse(t, 'zz:nope', 'zz:refund:nope:1', 1, 1) = 0, 'not a pack PayCraft credited';
  RAISE NOTICE 'PASS 261';
END $$;
ROLLBACK;
