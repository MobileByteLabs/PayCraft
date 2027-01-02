-- Migration 264: every alert kind the edge functions raise is one tenant_alerts accepts.
-- Run: psql -f supabase/tests/264_alert_kinds_refund_chargeback_test.sql (read-only).
DO $$
DECLARE def text;
BEGIN
  SELECT pg_get_constraintdef(oid) INTO def FROM pg_constraint
   WHERE conrelid = 'public.tenant_alerts'::regclass AND conname = 'tenant_alerts_shape';
  ASSERT def LIKE '%''refund''%' AND def LIKE '%''chargeback''%' AND def LIKE '%''high_value_abandon''%', 'refund / chargeback alerts cannot be stored';
  RAISE NOTICE 'PASS 264';
END $$;
