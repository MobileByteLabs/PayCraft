-- Migration 263: the ungated definer functions are closed to the public key, and a later
-- `CREATE OR REPLACE` of a wrapped function cannot silently drop its check.
-- Run: psql -f supabase/tests/263_lock_ungated_definer_functions_test.sql (read-only).
DO $$
DECLARE open_fns text;
BEGIN
  SELECT string_agg(p.oid::regprocedure::text, ', ') INTO open_fns
  FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
  WHERE n.nspname = 'public'
    AND (has_function_privilege('anon', p.oid, 'execute') OR
         (has_function_privilege('authenticated', p.oid, 'execute')
          AND p.proname NOT IN ('store_notification_last_received', 'tenant_revenue_metrics', 'tenant_providers_mode_readiness')))
    AND p.proname IN (
      'rotate_api_key', 'billing_canary_webhook_verdicts', 'tenant_api_key_verify',
      'entitlement_activity_earned_today', 'entitlement_ad_earned_today',
      'entitlement_currency_config', 'entitlement_currency_of', 'entitlement_subject_is_verified',
      'entitlement_subject_of_token', 'entitlement_subject_of_verified_token',
      'store_notification_last_received', 'tenant_revenue_metrics', 'tenant_providers_mode_readiness',
      'tenant_revenue_metrics_unchecked', 'tenant_providers_mode_readiness_unchecked', '_require_tenant_reader');
  ASSERT open_fns IS NULL, 'still open to the public key or any signed-in user: ' || open_fns;

  ASSERT (SELECT bool_and(p.prosrc LIKE '%_require_tenant_reader%') FROM pg_proc p
          WHERE p.proname IN ('tenant_revenue_metrics', 'tenant_providers_mode_readiness')
            AND p.pronamespace = 'public'::regnamespace),
    'a wrapped per-app read lost its membership check';
  RAISE NOTICE 'PASS 263';
END $$;
