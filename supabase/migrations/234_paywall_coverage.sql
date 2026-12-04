-- 234 — paywall coverage: every sellable product gets a package, and a product the published paywall cannot
-- render is FLAGGED rather than silently unsold.
--
-- THE GAP (live, 2026-12-04: Reels Downloader `pro-weekly`, $1.99/week, active, synced to Stripe in 13 currencies,
-- Razorpay INR and Google Play — and never shown on any paywall)
--   · `_tenant_products_upsert_core` assigns no package, so a product created after migration 151's one-shot
--     backfill has package_id NULL and its role (`$rc_weekly`) is absent from the default offering.
--   · The published component tree (revision 2) has package nodes for `$rc_monthly`, `$rc_three_month`,
--     `$rc_six_month` and `$rc_annual` only, so nothing can render weekly even though the SDK's canonical-role
--     fallback would resolve the product.
--   Nothing reported either fact. Readiness said every provider was green; the paywall page said nothing.
--
-- WHAT THIS ADDS
--   1. tenant_products_assign_package(tenant, type, interval) + a BEFORE INSERT trigger on tenant_products — a new
--      subscription / lifetime product lands in the current offering's package for its role (151's mapping, 151's
--      upsert), so `/config` offerings carry it the moment it exists. 151's backfill is re-run (idempotent) for the
--      rows created since.
--   2. tenant_paywall_coverage(p_tenant_id) — the active subscription / lifetime products whose role has NO
--      `package` node in the PUBLISHED tree. Read by /api/v1/readiness (`paywall_gaps`), the dashboard Paywall
--      page ("pro-weekly is sellable but not on your paywall") and the product-create route (a new product whose
--      interval the published tree does not render is flagged in the response). No published tree = no gaps:
--      the SDK then renders its built-in seed, which lists every plan.
--
-- Idempotent: CREATE OR REPLACE / IF NOT EXISTS everywhere; the backfill touches only package_id IS NULL rows.

-- ── 1. A product's package, assigned at insert ─────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.tenant_products_assign_package(
  p_tenant   uuid,
  p_type     text,
  p_interval text
) RETURNS uuid
LANGUAGE plpgsql
SET search_path TO 'public'
AS $$
DECLARE
  v_role text;
  off_id uuid;
  pkg_id uuid;
BEGIN
  -- Consumables and trials (which attach to a product) are not sold as cards of their own.
  IF p_type NOT IN ('subscription', 'lifetime') THEN RETURN NULL; END IF;
  v_role := public.tenant_products_package_role(p_type, p_interval);
  IF v_role IS NULL THEN RETURN NULL; END IF;  -- a cadence 151 does not map: left for the operator, never guessed

  SELECT id INTO off_id FROM tenant_offerings
   WHERE tenant_id = p_tenant AND is_current ORDER BY created_at LIMIT 1;
  IF off_id IS NULL THEN
    SELECT id INTO off_id FROM tenant_offerings WHERE tenant_id = p_tenant AND identifier = 'default';
  END IF;
  IF off_id IS NULL THEN
    INSERT INTO tenant_offerings (tenant_id, identifier, display_name, is_current)
    VALUES (p_tenant, 'default', 'Default', true)
    RETURNING id INTO off_id;
  END IF;

  INSERT INTO tenant_packages (offering_id, tenant_id, role_identifier, display_name)
  VALUES (off_id, p_tenant, v_role, v_role)
  ON CONFLICT (offering_id, role_identifier) DO UPDATE SET display_name = tenant_packages.display_name
  RETURNING id INTO pkg_id;
  RETURN pkg_id;
END;
$$;

COMMENT ON FUNCTION public.tenant_products_assign_package(uuid, text, text) IS
  'The current offering''s package for a (type, interval) — created if missing. NULL for a consumable, a trial '
  'or an unmapped cadence. Used by the tenant_products insert trigger and the 234 backfill.';

CREATE OR REPLACE FUNCTION public.tenant_products_default_package()
RETURNS trigger
LANGUAGE plpgsql
SET search_path TO 'public'
AS $$
BEGIN
  IF NEW.package_id IS NULL THEN
    NEW.package_id := public.tenant_products_assign_package(NEW.tenant_id, NEW.type::text, NEW."interval");
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS tenant_products_default_package ON public.tenant_products;
CREATE TRIGGER tenant_products_default_package
  BEFORE INSERT ON public.tenant_products
  FOR EACH ROW EXECUTE FUNCTION public.tenant_products_default_package();

-- Backfill — the rows created since 151 ran (measured 2026-12-04: Reels `pro-weekly`). Same scope as 151, minus
-- the RAISE: a product 151 cannot map stays unpackaged and shows up in tenant_paywall_coverage instead.
UPDATE tenant_products tp
   SET package_id = public.tenant_products_assign_package(tp.tenant_id, tp.type::text, tp."interval")
 WHERE tp.package_id IS NULL;

-- ── 2. What the published paywall cannot sell ──────────────────────────────────────────────────────────────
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
      SELECT COALESCE(
        (SELECT k.role_identifier FROM tenant_packages k WHERE k.id = tp.package_id),
        public.tenant_products_package_role(tp.type::text, tp."interval")
      ) AS role
    ) r
   WHERE tp.tenant_id = p_tenant_id
     AND tp.active
     AND tp.type::text IN ('subscription', 'lifetime')
     AND r.role IS NOT NULL
     AND NOT EXISTS (SELECT 1 FROM rendered WHERE rendered.role = r.role)
   ORDER BY tp.display_order, tp.sku;
END;
$$;

COMMENT ON FUNCTION public.tenant_paywall_coverage(uuid) IS
  'Active subscription / lifetime products whose package role has no package node in the PUBLISHED paywall tree '
  '— sellable, synced, and invisible to buyers. Empty when nothing is published (the SDK seed lists every plan).';

REVOKE ALL ON FUNCTION public.tenant_products_assign_package(uuid, text, text) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.tenant_paywall_coverage(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.tenant_products_assign_package(uuid, text, text) TO service_role;
GRANT EXECUTE ON FUNCTION public.tenant_paywall_coverage(uuid) TO authenticated, service_role;
