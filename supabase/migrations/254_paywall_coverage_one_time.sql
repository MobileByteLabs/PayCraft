-- 254 — paywall coverage sees one-time products again.
--
-- Migration 205 renamed the product type 'lifetime' to 'one_time'; tenant_paywall_coverage (234) still asked
-- for 'lifetime', so since then no one-time product was ever reported as missing from the paywall. Found
-- 2026-12-26: Status Saver's active day pass had no card on the published tree and coverage returned nothing.
-- One-time ACCESS products (a lifetime unlock, a timed pass) are checked against the $rc_lifetime card, which is
-- what the SDK binds them to; coin packs (grant_quantity > 0) are not paywall items and stay out.

CREATE OR REPLACE FUNCTION public.tenant_paywall_coverage(p_tenant_id uuid)
RETURNS TABLE (
  product_id      uuid,
  sku             text,
  display_name    text,
  "interval"      text,
  role_identifier text,
  reason          text
)
LANGUAGE plpgsql
STABLE SECURITY DEFINER
SET search_path TO 'public'
AS $$
DECLARE
  v_tree jsonb;
BEGIN
  -- A signed-in caller must administer the tenant; the service role (no auth.uid()) is the API routes.
  IF auth.uid() IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM tenant_admins WHERE tenant_id = p_tenant_id AND user_id = auth.uid()
  ) THEN
    RAISE EXCEPTION 'forbidden' USING ERRCODE = 'insufficient_privilege';
  END IF;

  SELECT published_workflow INTO v_tree FROM tenant_paywall WHERE tenant_id = p_tenant_id;
  IF v_tree IS NULL THEN RETURN; END IF;  -- no published tree: the SDK's seed lists every plan

  RETURN QUERY
  WITH rendered AS (
    SELECT DISTINCT (x #>> '{}') AS role
      FROM jsonb_path_query(v_tree, '$.** ? (@.type == "package").package_id') AS x
  )
  SELECT tp.id,
         tp.sku,
         tp.display_name,
         tp."interval"::text,
         r.role,
         format('%s is sellable but not on your paywall — the published tree has no %s package card.',
                tp.sku, r.role)
    FROM tenant_products tp
    CROSS JOIN LATERAL (
      -- A one-time ACCESS product is what the SDK shows on the $rc_lifetime card, whatever package row it was
      -- filed under (its type is served as "lifetime"; tenant_products_package_role files 'one_time' as custom).
      SELECT CASE WHEN tp.type::text IN ('lifetime', 'one_time') THEN '$rc_lifetime' ELSE COALESCE(
        (SELECT k.role_identifier FROM tenant_packages k WHERE k.id = tp.package_id),
        public.tenant_products_package_role(tp.type::text, tp."interval")
      ) END AS role
    ) r
   WHERE tp.tenant_id = p_tenant_id
     AND tp.active
     AND tp.type::text IN ('subscription', 'lifetime', 'one_time')
     AND COALESCE(tp.grant_quantity, 0) = 0  -- a coin pack is sold in the app's store screen, not on the paywall
     AND r.role IS NOT NULL
     AND NOT EXISTS (SELECT 1 FROM rendered WHERE rendered.role = r.role)
   ORDER BY tp.display_order, tp.sku;
END;
$$;


COMMENT ON FUNCTION public.tenant_paywall_coverage(uuid) IS
  'Active subscription / one-time access products whose package role has no package node in the PUBLISHED paywall tree '
  '— sellable, synced, and invisible to buyers. Empty when nothing is published (the SDK seed lists every plan).';
