-- Migration 260 — buyer-entered coupon codes at checkout: the redemption ledger.
--
-- checkout-initiate now takes `coupon_code`. A discounted purchase is counted when the provider confirms
-- the payment; a 100%-off code is granted by PayCraft itself with no payment. Both write ONE row here per
-- purchase, keyed by `ref`, so a webhook redelivery or a double click never counts (or grants) twice.
--
--   paid     ref = '<provider>:<provider payment/session/subscription id>'   never refused — money moved
--   granted  ref = 'coupon:<coupon id>:<mode>:<lower(email)>'                one free grant per buyer per code
--
-- times_redeemed counts LIVE redemptions only: a test-mode run must not use up a real code.

CREATE TABLE IF NOT EXISTS public.coupon_redemptions (
  id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id  UUID NOT NULL REFERENCES public.tenants(id) ON DELETE CASCADE,
  coupon_id  UUID NOT NULL REFERENCES public.tenant_coupons(id) ON DELETE CASCADE,
  email      TEXT NOT NULL,
  sku        TEXT,
  mode       TEXT NOT NULL DEFAULT 'live' CHECK (mode IN ('live', 'test')),
  kind       TEXT NOT NULL CHECK (kind IN ('paid', 'granted')),
  ref        TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX IF NOT EXISTS coupon_redemptions_tenant_ref_key ON public.coupon_redemptions (tenant_id, ref);
CREATE INDEX IF NOT EXISTS coupon_redemptions_coupon_idx ON public.coupon_redemptions (coupon_id, created_at DESC);

ALTER TABLE public.coupon_redemptions ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "coupon_redemptions_admin_select" ON public.coupon_redemptions;
CREATE POLICY "coupon_redemptions_admin_select" ON public.coupon_redemptions FOR SELECT
  USING (tenant_id IN (SELECT tenant_id FROM public.tenant_admins WHERE user_id = auth.uid()));

-- 'ok' | 'duplicate' (this ref is already recorded) | 'exhausted' (granted only: the code ran out, expired or
-- was switched off between the check and the grant). The coupon row is locked, so two buyers racing for the
-- last redemption cannot both get it.
CREATE OR REPLACE FUNCTION public.tenant_coupon_redeem(
  p_tenant_id UUID, p_coupon_id UUID, p_email TEXT, p_sku TEXT, p_mode TEXT, p_kind TEXT, p_ref TEXT
) RETURNS TEXT LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  c tenant_coupons%ROWTYPE;
BEGIN
  SELECT * INTO c FROM tenant_coupons WHERE id = p_coupon_id AND tenant_id = p_tenant_id FOR UPDATE;
  IF NOT FOUND THEN RETURN 'exhausted'; END IF;
  IF EXISTS (SELECT 1 FROM coupon_redemptions WHERE tenant_id = p_tenant_id AND ref = p_ref) THEN
    RETURN 'duplicate';
  END IF;
  IF p_kind = 'granted' AND (
       NOT c.active
       OR (c.redeem_by IS NOT NULL AND c.redeem_by <= NOW())
       OR (p_mode = 'live' AND c.max_redemptions IS NOT NULL AND c.times_redeemed >= c.max_redemptions)
     ) THEN
    RETURN 'exhausted';
  END IF;
  INSERT INTO coupon_redemptions (tenant_id, coupon_id, email, sku, mode, kind, ref)
  VALUES (p_tenant_id, p_coupon_id, lower(p_email), p_sku, p_mode, p_kind, p_ref);
  IF p_mode = 'live' THEN
    UPDATE tenant_coupons SET times_redeemed = times_redeemed + 1, updated_at = NOW() WHERE id = p_coupon_id;
  END IF;
  RETURN 'ok';
END $$;

-- Undo a redemption whose grant then failed, so the buyer can try the code again.
CREATE OR REPLACE FUNCTION public.tenant_coupon_unredeem(p_tenant_id UUID, p_ref TEXT)
RETURNS VOID LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  r coupon_redemptions%ROWTYPE;
BEGIN
  DELETE FROM coupon_redemptions WHERE tenant_id = p_tenant_id AND ref = p_ref RETURNING * INTO r;
  IF FOUND AND r.mode = 'live' THEN
    UPDATE tenant_coupons SET times_redeemed = GREATEST(times_redeemed - 1, 0), updated_at = NOW() WHERE id = r.coupon_id;
  END IF;
END $$;

REVOKE ALL ON FUNCTION public.tenant_coupon_redeem(UUID, UUID, TEXT, TEXT, TEXT, TEXT, TEXT) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.tenant_coupon_unredeem(UUID, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.tenant_coupon_redeem(UUID, UUID, TEXT, TEXT, TEXT, TEXT, TEXT) TO service_role;
GRANT EXECUTE ON FUNCTION public.tenant_coupon_unredeem(UUID, TEXT) TO service_role;
