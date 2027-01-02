-- 265: reset one app's PayCraft sandbox.
--
-- Removes everything the built-in test provider (`sandbox`, always mode test) wrote for one app: its test
-- subscribers, their entitlements, the units its test purchases credited or took back, and its checkout
-- attempts. Nothing of another provider and nothing live is touched — every delete names provider 'sandbox'
-- (the ledger has no provider column, so its sandbox rows are the ones keyed 'sandbox:…' in test mode).
-- ponytail: units an app's server already CLAIMED from a sandbox purchase stay as that server's own spend
-- rows; clear them from the app's side if a test claimed sandbox units.
CREATE OR REPLACE FUNCTION public.sandbox_reset(p_tenant_id uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE v_subs int; v_ents int; v_units int; v_attempts int;
BEGIN
  IF p_tenant_id IS NULL THEN RAISE EXCEPTION 'tenant required' USING ERRCODE = '22023'; END IF;
  DELETE FROM subscriptions WHERE tenant_id = p_tenant_id AND provider = 'sandbox' AND mode = 'test';
  GET DIAGNOSTICS v_subs = ROW_COUNT;
  DELETE FROM entitlement_records WHERE tenant_id = p_tenant_id AND provider = 'sandbox';
  GET DIAGNOSTICS v_ents = ROW_COUNT;
  DELETE FROM entitlement_balance_ledger WHERE tenant_id = p_tenant_id AND mode = 'test' AND idempotency_key LIKE 'sandbox:%';
  GET DIAGNOSTICS v_units = ROW_COUNT;
  DELETE FROM checkout_attempts WHERE tenant_id = p_tenant_id AND provider = 'sandbox' AND mode = 'test';
  GET DIAGNOSTICS v_attempts = ROW_COUNT;
  RETURN jsonb_build_object('subscribers', v_subs, 'entitlements', v_ents, 'unit_entries', v_units, 'attempts', v_attempts);
END $$;
REVOKE ALL ON FUNCTION public.sandbox_reset(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.sandbox_reset(uuid) TO service_role;
