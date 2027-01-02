-- Migration 265: sandbox_reset clears one app's sandbox rows and nothing else. Rolled back: leaves no data.
-- Run: psql -f supabase/tests/265_sandbox_reset_test.sql
BEGIN;
DO $$
DECLARE t uuid; other uuid; r jsonb;
BEGIN
  SELECT id INTO t FROM tenants ORDER BY created_at LIMIT 1;
  SELECT id INTO other FROM tenants WHERE id <> t ORDER BY created_at LIMIT 1;
  INSERT INTO subscriptions (email, provider, provider_subscription_id, plan, status, mode, tenant_id, current_period_end) VALUES
    ('t265-a@example.com', 'sandbox', 'sbx_t265a', 'p', 'active', 'test', t, now() + interval '1 day'),
    ('t265-b@example.com', 'stripe',  'sub_t265b', 'p', 'active', 'test', t, now() + interval '1 day'),
    ('t265-c@example.com', 'sandbox', 'sbx_t265c', 'p', 'active', 'test', other, now() + interval '1 day');
  r := sandbox_reset(t);
  ASSERT (r->>'subscribers')::int >= 1, 'the sandbox subscriber was not removed';
  ASSERT NOT EXISTS (SELECT 1 FROM subscriptions WHERE email = 't265-a@example.com'), 'sandbox row survived';
  ASSERT EXISTS (SELECT 1 FROM subscriptions WHERE email = 't265-b@example.com'), 'a real provider''s test row was removed';
  ASSERT EXISTS (SELECT 1 FROM subscriptions WHERE email = 't265-c@example.com'), 'another app''s sandbox row was removed';
  ASSERT NOT has_function_privilege('anon', 'public.sandbox_reset(uuid)', 'execute')
     AND NOT has_function_privilege('authenticated', 'public.sandbox_reset(uuid)', 'execute'), 'sandbox_reset is callable with a public key';
  RAISE NOTICE 'PASS 265';
END $$;
ROLLBACK;
