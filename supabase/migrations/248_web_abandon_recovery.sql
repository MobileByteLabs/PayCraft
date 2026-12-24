-- 246_web_abandon_recovery.sql
--
-- Web abandon recovery (paycraft-web-abandon-recovery): the web buyer is the only abandoner PayCraft never
-- contacts (the app lane's ResumeNudgeScheduler excludes web). When attempt-stitch closes a WEB attempt as
-- abandoned / recoverable-failed, attempt-recover (same 5-min tick) emails that buyer ONE AI-personalized
-- win-back with a dedicated-coupon offer that deep-links back into checkout, and fires a dollar-weighted
-- high_value_abandon owner alert. The loop closes when the buyer returns and is granted.
--
-- This migration adds:
--   · tenant_recovery_config  — per-tenant opt-in, dedicated recovery coupon, sender identity (OQ1/OQ2)
--   · attempt_recoveries      — one row per attempt (UNIQUE) — the recovery ledger; buyer-facing email + AI
--                               body live HERE, never in paywall_events/attempt_events (GOAL D6)
--   · recovery_due / recovery_record / recovery_mark_state / recovery_mark_recovered  — service-role RPCs
--   · tenant_alert_prefs.high_value_abandon + the tenant_alert_record WHEN for the new owner-alert kind
--
-- Idempotent per PayCraft migration rules (CREATE … IF NOT EXISTS / ADD COLUMN IF NOT EXISTS /
-- DROP POLICY IF EXISTS / CREATE OR REPLACE / DO-guarded constraints).

-- ── tenant_recovery_config ───────────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.tenant_recovery_config (
  tenant_id       UUID PRIMARY KEY REFERENCES public.tenants(id) ON DELETE CASCADE,
  enabled         BOOLEAN NOT NULL DEFAULT FALSE,
  coupon_id       UUID REFERENCES public.tenant_coupons(id) ON DELETE SET NULL, -- dedicated recovery coupon (OQ2)
  from_name       TEXT,                 -- tenant verified sender (OQ1); unverified → PayCraft shared sender
  from_email      TEXT,
  sender_verified BOOLEAN NOT NULL DEFAULT FALSE,
  checkout_url    TEXT,                 -- the tenant's own /checkout page; the email CTA deep-links here (https)
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Buyers who opted out of recovery emails (the email's unsubscribe link). recovery_due excludes them.
CREATE TABLE IF NOT EXISTS public.recovery_optouts (
  tenant_id  UUID NOT NULL REFERENCES public.tenants(id) ON DELETE CASCADE,
  email      TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, email)
);
ALTER TABLE public.recovery_optouts ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS recovery_optouts_service_role ON public.recovery_optouts;
CREATE POLICY recovery_optouts_service_role ON public.recovery_optouts
  FOR ALL USING (current_setting('role') = 'service_role') WITH CHECK (current_setting('role') = 'service_role');

ALTER TABLE public.tenant_recovery_config ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_recovery_config_admin_select ON public.tenant_recovery_config;
CREATE POLICY tenant_recovery_config_admin_select ON public.tenant_recovery_config
  FOR SELECT TO authenticated
  USING (tenant_id IN (SELECT ta.tenant_id FROM tenant_admins ta WHERE ta.user_id = auth.uid()));
DROP POLICY IF EXISTS tenant_recovery_config_service_role ON public.tenant_recovery_config;
CREATE POLICY tenant_recovery_config_service_role ON public.tenant_recovery_config
  FOR ALL USING (current_setting('role') = 'service_role') WITH CHECK (current_setting('role') = 'service_role');

-- Saved only through this RPC (owns the rules, error codes recovery_*); mirrored by dashboard/lib/recovery.ts.
CREATE OR REPLACE FUNCTION public.tenant_recovery_config_save(
  p_tenant_id       UUID,
  p_enabled         BOOLEAN,
  p_coupon_id       UUID,
  p_from_name       TEXT,
  p_from_email      TEXT,
  p_sender_verified BOOLEAN DEFAULT FALSE,
  p_checkout_url    TEXT    DEFAULT NULL
) RETURNS public.tenant_recovery_config
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE v_row public.tenant_recovery_config;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM tenant_admins WHERE tenant_id = p_tenant_id AND user_id = auth.uid()) THEN
    RAISE EXCEPTION 'forbidden' USING ERRCODE = '42501';
  END IF;
  -- A dedicated coupon, when set, must be this tenant's own.
  IF p_coupon_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM tenant_coupons c WHERE c.id = p_coupon_id AND c.tenant_id = p_tenant_id
  ) THEN
    RAISE EXCEPTION 'recovery_coupon_unknown' USING ERRCODE = '22023';
  END IF;
  -- Can't turn recovery on without a coupon to offer.
  IF p_enabled AND p_coupon_id IS NULL THEN
    RAISE EXCEPTION 'recovery_coupon_required' USING ERRCODE = '22023';
  END IF;
  -- Can't turn recovery on without a checkout URL to send the buyer back to (https only).
  IF p_enabled AND (p_checkout_url IS NULL OR p_checkout_url !~ '^https://') THEN
    RAISE EXCEPTION 'recovery_checkout_url_invalid' USING ERRCODE = '22023';
  END IF;
  -- A verified sender needs an address.
  IF p_sender_verified AND (p_from_email IS NULL OR position('@' IN p_from_email) = 0) THEN
    RAISE EXCEPTION 'recovery_sender_invalid' USING ERRCODE = '22023';
  END IF;

  INSERT INTO tenant_recovery_config (tenant_id, enabled, coupon_id, from_name, from_email, sender_verified, checkout_url, updated_at)
  VALUES (p_tenant_id, COALESCE(p_enabled, FALSE), p_coupon_id, p_from_name, p_from_email, COALESCE(p_sender_verified, FALSE), p_checkout_url, now())
  ON CONFLICT (tenant_id) DO UPDATE SET
    enabled = EXCLUDED.enabled, coupon_id = EXCLUDED.coupon_id, from_name = EXCLUDED.from_name,
    from_email = EXCLUDED.from_email, sender_verified = EXCLUDED.sender_verified, checkout_url = EXCLUDED.checkout_url, updated_at = now()
  RETURNING * INTO v_row;
  RETURN v_row;
END; $$;
DROP FUNCTION IF EXISTS public.tenant_recovery_config_save(UUID, BOOLEAN, UUID, TEXT, TEXT, BOOLEAN);
REVOKE ALL ON FUNCTION public.tenant_recovery_config_save(UUID, BOOLEAN, UUID, TEXT, TEXT, BOOLEAN, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.tenant_recovery_config_save(UUID, BOOLEAN, UUID, TEXT, TEXT, BOOLEAN, TEXT) TO authenticated, service_role;

-- ── attempt_recoveries (the recovery ledger) ───────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.attempt_recoveries (
  id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id    UUID NOT NULL REFERENCES public.tenants(id) ON DELETE CASCADE,
  attempt_ref  UUID NOT NULL REFERENCES public.checkout_attempts(id) ON DELETE CASCADE, -- the reliable key (web attempts often carry no text attempt_id)
  user_ref     TEXT NOT NULL,                 -- sha256(tenant:lower(email)) — same hash events stores, for the funnel join
  email        TEXT NOT NULL,                 -- buyer-facing channel (like billing_issues.email); never copied into event tables
  mode         TEXT NOT NULL CHECK (mode IN ('live', 'test')),
  state        TEXT NOT NULL DEFAULT 'eligible'
               CHECK (state IN ('eligible', 'messaged', 'clicked', 'recovered', 'expired', 'suppressed')),
  skip_reason  TEXT,
  offer_id     UUID REFERENCES public.winback_offers(id) ON DELETE SET NULL,
  ai_source    TEXT CHECK (ai_source IN ('model', 'fallback')),
  subject      TEXT,
  body         TEXT,
  cta_url      TEXT,
  sent_at      TIMESTAMPTZ,
  clicked_at   TIMESTAMPTZ,
  recovered_at TIMESTAMPTZ,
  revenue_cents INTEGER,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT attempt_recoveries_once_per_attempt UNIQUE (attempt_ref)
);
CREATE INDEX IF NOT EXISTS attempt_recoveries_tenant_time ON public.attempt_recoveries (tenant_id, created_at DESC);
CREATE INDEX IF NOT EXISTS attempt_recoveries_buyer       ON public.attempt_recoveries (tenant_id, mode, user_ref, created_at DESC);
CREATE INDEX IF NOT EXISTS attempt_recoveries_open        ON public.attempt_recoveries (tenant_id, mode, user_ref) WHERE state IN ('messaged', 'clicked');

ALTER TABLE public.attempt_recoveries ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS attempt_recoveries_admin_select ON public.attempt_recoveries;
CREATE POLICY attempt_recoveries_admin_select ON public.attempt_recoveries
  FOR SELECT TO authenticated
  USING (tenant_id IN (SELECT ta.tenant_id FROM tenant_admins ta WHERE ta.user_id = auth.uid()));
DROP POLICY IF EXISTS attempt_recoveries_service_role ON public.attempt_recoveries;
CREATE POLICY attempt_recoveries_service_role ON public.attempt_recoveries
  FOR ALL USING (current_setting('role') = 'service_role') WITH CHECK (current_setting('role') = 'service_role');

-- Candidate web abandons the recover step should consider. Cheap set filtering only (lane, enabled, not
-- premium, within the per-buyer cap, not already recorded, in window); the TS handler (recover.ts) applies
-- the failure-cause-recoverable test and builds the AI facts. Value is NOT filtered here (floor is $0, OQ3) —
-- the product price + currency ride out for the AI message and the owner-alert threshold. Service-role only.
CREATE OR REPLACE FUNCTION public.recovery_due(
  p_now           TIMESTAMPTZ DEFAULT now(),
  p_lookback_min  INTEGER     DEFAULT 1440,
  p_cap_days      INTEGER     DEFAULT 14,
  p_limit         INTEGER     DEFAULT 200
) RETURNS TABLE (
  attempt_ref UUID, tenant_id UUID, mode TEXT, email TEXT, plan TEXT, provider TEXT, outcome TEXT,
  error_class TEXT, error_code TEXT, occurred_at TIMESTAMPTZ,
  product_name TEXT, amount_cents INTEGER, currency TEXT, plan_interval TEXT, trial_days INTEGER
)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT a.id, a.tenant_id, a.mode, a.email, a.plan, a.provider, a.outcome,
         a.error_class, a.error_code, a.occurred_at,
         tp.display_name, tp.base_price_cents, tp.base_currency, tp.interval, tp.trial_duration_days
  FROM checkout_attempts a
  JOIN tenant_recovery_config rc ON rc.tenant_id = a.tenant_id AND rc.enabled
  LEFT JOIN tenant_products tp ON tp.tenant_id = a.tenant_id AND tp.sku = a.plan
  WHERE a.provider NOT IN ('google_play', 'app_store')        -- web lane only
    AND a.email IS NOT NULL
    AND a.outcome IN ('abandoned', 'payment_failed')
    AND a.occurred_at > p_now - make_interval(mins => p_lookback_min)
    AND NOT EXISTS (SELECT 1 FROM attempt_recoveries r WHERE r.attempt_ref = a.id)
    -- cap: at most one recovery per buyer per cap_days
    AND NOT EXISTS (
      SELECT 1 FROM attempt_recoveries r
      WHERE r.tenant_id = a.tenant_id AND r.mode = a.mode AND lower(r.email) = lower(a.email)
        AND r.created_at > p_now - make_interval(days => p_cap_days)
    )
    -- not already a subscriber
    AND NOT EXISTS (
      SELECT 1 FROM subscriptions s
      WHERE s.tenant_id = a.tenant_id AND s.mode = a.mode AND lower(s.email) = lower(a.email)
        AND s.status IN ('active', 'trialing')
    )
    -- buyer did not opt out of recovery emails
    AND NOT EXISTS (
      SELECT 1 FROM recovery_optouts o
      WHERE o.tenant_id = a.tenant_id AND lower(o.email) = lower(a.email)
    )
  ORDER BY a.occurred_at DESC
  LIMIT p_limit;
$$;
REVOKE ALL ON FUNCTION public.recovery_due(TIMESTAMPTZ, INTEGER, INTEGER, INTEGER) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.recovery_due(TIMESTAMPTZ, INTEGER, INTEGER, INTEGER) TO service_role;

-- Record one recovery (service role). UNIQUE(attempt_ref) makes it idempotent: a second call for the same
-- attempt returns the existing row's id, never a second email. p_skip_reason set ⇒ state 'suppressed'.
CREATE OR REPLACE FUNCTION public.recovery_record(
  p_tenant_id   UUID,
  p_attempt_ref UUID,
  p_user_ref    TEXT,
  p_email       TEXT,
  p_mode        TEXT,
  p_offer_id    UUID,
  p_ai_source   TEXT,
  p_subject     TEXT,
  p_body        TEXT,
  p_cta_url     TEXT,
  p_skip_reason TEXT DEFAULT NULL,
  p_now         TIMESTAMPTZ DEFAULT now()
) RETURNS UUID
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE v_id UUID;
BEGIN
  IF auth.role() IS DISTINCT FROM 'service_role' THEN
    RAISE EXCEPTION 'forbidden' USING ERRCODE = '42501';
  END IF;
  INSERT INTO attempt_recoveries (tenant_id, attempt_ref, user_ref, email, mode, state, skip_reason,
                                  offer_id, ai_source, subject, body, cta_url, sent_at)
  VALUES (p_tenant_id, p_attempt_ref, p_user_ref, p_email, p_mode,
          CASE WHEN p_skip_reason IS NOT NULL THEN 'suppressed' ELSE 'messaged' END,
          p_skip_reason, p_offer_id, p_ai_source, p_subject, p_body, p_cta_url,
          CASE WHEN p_skip_reason IS NULL THEN p_now END)
  ON CONFLICT (attempt_ref) DO NOTHING
  RETURNING id INTO v_id;
  IF v_id IS NULL THEN
    SELECT id INTO v_id FROM attempt_recoveries WHERE attempt_ref = p_attempt_ref;
  END IF;
  RETURN v_id;
END; $$;
REVOKE ALL ON FUNCTION public.recovery_record(UUID, UUID, TEXT, TEXT, TEXT, UUID, TEXT, TEXT, TEXT, TEXT, TEXT, TIMESTAMPTZ) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.recovery_record(UUID, UUID, TEXT, TEXT, TEXT, UUID, TEXT, TEXT, TEXT, TEXT, TEXT, TIMESTAMPTZ) TO service_role;

-- Move a recovery's state (clicked when the buyer opens the CTA; expired when the offer lapses). Service role.
CREATE OR REPLACE FUNCTION public.recovery_mark_state(
  p_id UUID, p_state TEXT, p_now TIMESTAMPTZ DEFAULT now()
) RETURNS VOID
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  IF auth.role() IS DISTINCT FROM 'service_role' THEN
    RAISE EXCEPTION 'forbidden' USING ERRCODE = '42501';
  END IF;
  UPDATE attempt_recoveries
     SET state = p_state,
         clicked_at = CASE WHEN p_state = 'clicked' AND clicked_at IS NULL THEN p_now ELSE clicked_at END
   WHERE id = p_id;
END; $$;
REVOKE ALL ON FUNCTION public.recovery_mark_state(UUID, TEXT, TIMESTAMPTZ) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.recovery_mark_state(UUID, TEXT, TIMESTAMPTZ) TO service_role;

-- Close the loop: a grant for a buyer with an open recovery stamps it recovered + revenue (the product price
-- of the recovered attempt's plan). Keyed by BUYER (tenant, mode, user_ref), because the buyer may return in a
-- fresh checkout (a new attempt) — the recovery is still what brought them back. Best-effort, called from
-- reconcileEntitlement; a no-op when the buyer had no open recovery. Returns the number stamped.
CREATE OR REPLACE FUNCTION public.recovery_mark_recovered(
  p_tenant_id UUID, p_user_ref TEXT, p_mode TEXT, p_now TIMESTAMPTZ DEFAULT now()
) RETURNS INTEGER
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE v_count INTEGER;
BEGIN
  IF auth.role() IS DISTINCT FROM 'service_role' THEN
    RAISE EXCEPTION 'forbidden' USING ERRCODE = '42501';
  END IF;
  WITH stamped AS (
    UPDATE attempt_recoveries r
       SET state = 'recovered',
           recovered_at = p_now,
           revenue_cents = COALESCE(r.revenue_cents, (
             SELECT tp.base_price_cents FROM checkout_attempts a
             JOIN tenant_products tp ON tp.tenant_id = a.tenant_id AND tp.sku = a.plan
             WHERE a.id = r.attempt_ref))
     WHERE r.tenant_id = p_tenant_id AND r.mode = p_mode AND r.user_ref = p_user_ref
       AND r.state IN ('messaged', 'clicked')
    RETURNING 1)
  SELECT count(*)::int INTO v_count FROM stamped;
  RETURN v_count;
END; $$;
REVOKE ALL ON FUNCTION public.recovery_mark_recovered(UUID, TEXT, TEXT, TIMESTAMPTZ) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.recovery_mark_recovered(UUID, TEXT, TEXT, TIMESTAMPTZ) TO service_role;

-- ── Owner alert toggle for the new kind ────────────────────────────────────────────────────────────
-- tenant_alert_record (211) has `ELSE TRUE`, so 'high_value_abandon' already delivers; add the explicit column
-- + WHEN so a tenant can turn it off like any other kind. CREATE OR REPLACE keeps the identical signature.
ALTER TABLE public.tenant_alert_prefs
  ADD COLUMN IF NOT EXISTS high_value_abandon BOOLEAN NOT NULL DEFAULT TRUE;

CREATE OR REPLACE FUNCTION public.tenant_alert_record(
  p_tenant_id   UUID,
  p_kind        TEXT,
  p_severity    TEXT,
  p_dedupe_key  TEXT,
  p_title       TEXT,
  p_body        TEXT,
  p_payload     JSONB       DEFAULT '{}'::jsonb,
  p_body_html   TEXT        DEFAULT NULL,
  p_stage       TEXT        DEFAULT NULL,
  p_code        TEXT        DEFAULT NULL,
  p_correlation TEXT        DEFAULT NULL,
  p_now         TIMESTAMPTZ DEFAULT now()
) RETURNS UUID
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_on BOOLEAN;
  v_id UUID;
BEGIN
  IF auth.role() IS DISTINCT FROM 'service_role' THEN
    RAISE EXCEPTION 'forbidden' USING ERRCODE = '42501';
  END IF;
  SELECT CASE p_kind
           WHEN 'paid_not_granted'   THEN p.paid_not_granted
           WHEN 'webhook_sig_fail'   THEN p.webhook_sig_fail
           WHEN 'webhook_proc_fail'  THEN p.webhook_proc_fail
           WHEN 'failure_rate_spike' THEN p.failure_rate_spike
           WHEN 'abandon_digest'     THEN p.abandon_digest
           WHEN 'decline_digest'     THEN p.decline_digest
           WHEN 'high_value_abandon' THEN p.high_value_abandon
           WHEN 'limit_warn'         THEN p.limit_warn
           WHEN 'limit_hit'          THEN p.limit_hit
           WHEN 'webhook_fail'       THEN p.webhook_fail
           WHEN 'sub_expiry'         THEN p.sub_expiry
           ELSE TRUE
         END
    INTO v_on
    FROM tenant_alert_prefs p WHERE p.tenant_id = p_tenant_id;
  IF v_on IS FALSE THEN RETURN NULL; END IF;   -- no prefs row = every kind on (025's defaults)

  BEGIN
    INSERT INTO tenant_alerts (tenant_id, kind, severity, dedupe_key, title, body, body_html, stage, code,
                               correlation, payload, created_at)
    VALUES (p_tenant_id, p_kind, p_severity, left(p_dedupe_key, 200), left(p_title, 200), left(COALESCE(p_body, ''), 4000),
            p_body_html, p_stage, left(p_code, 48), p_correlation, COALESCE(p_payload, '{}'::jsonb), p_now)
    RETURNING id INTO v_id;
  EXCEPTION WHEN unique_violation THEN
    RETURN NULL;
  END;
  RETURN v_id;
END; $$;
REVOKE ALL ON FUNCTION public.tenant_alert_record(UUID, TEXT, TEXT, TEXT, TEXT, TEXT, JSONB, TEXT, TEXT, TEXT, TEXT, TIMESTAMPTZ) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.tenant_alert_record(UUID, TEXT, TEXT, TEXT, TEXT, TEXT, JSONB, TEXT, TEXT, TEXT, TEXT, TIMESTAMPTZ) TO service_role;

-- ── Owner alert feed: recent high-value web abandons ───────────────────────────────────────────────
-- Recent WEB-lane abandons/failures with the product price joined, for the engine's high_value_abandon rule
-- (the TS side applies the value threshold + builds the "why" from failure-reason). The 24 h store dedupe on
-- (tenant, kind, attempt uuid) stops a repeat alert for the same attempt. Service role only.
CREATE OR REPLACE FUNCTION public.attempt_alert_high_value_abandons(
  p_now TIMESTAMPTZ DEFAULT now(), p_window_min INTEGER DEFAULT 60
) RETURNS TABLE (
  attempt_ref UUID, tenant_id UUID, mode TEXT, plan TEXT, provider TEXT, outcome TEXT,
  error_class TEXT, error_code TEXT, base_price_cents INTEGER, base_currency TEXT, occurred_at TIMESTAMPTZ
)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT a.id, a.tenant_id, a.mode, a.plan, a.provider, a.outcome,
         a.error_class, a.error_code, tp.base_price_cents, tp.base_currency, a.occurred_at
  FROM checkout_attempts a
  LEFT JOIN tenant_products tp ON tp.tenant_id = a.tenant_id AND tp.sku = a.plan
  WHERE a.provider NOT IN ('google_play', 'app_store')
    AND a.outcome IN ('abandoned', 'payment_failed')
    AND a.occurred_at > p_now - make_interval(mins => p_window_min)
    AND tp.base_price_cents IS NOT NULL
  ORDER BY tp.base_price_cents DESC, a.occurred_at DESC;
$$;
REVOKE ALL ON FUNCTION public.attempt_alert_high_value_abandons(TIMESTAMPTZ, INTEGER) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.attempt_alert_high_value_abandons(TIMESTAMPTZ, INTEGER) TO service_role;

-- ── T8: close the loop when the buyer subscribes ───────────────────────────────────────────────────
-- The web buyer returns (via the recovery email's deep link or otherwise) and a subscription goes active:
-- stamp their open recovery recovered + revenue. Lane-correct (only the WEB subscriptions row carries the
-- email the recovery is keyed on), so no change to the generic reconcileEntitlement path. user_ref is the
-- SAME hash _shared/winback-offer.ts#buyerRef / events store: sha256(tenant:lower(email)).
CREATE OR REPLACE FUNCTION public.recovery_close_on_subscribe() RETURNS TRIGGER
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE v_ref TEXT;
BEGIN
  IF NEW.status NOT IN ('active', 'trialing') OR NEW.email IS NULL THEN RETURN NEW; END IF;
  v_ref := encode(extensions.digest(NEW.tenant_id::text || ':' || lower(NEW.email), 'sha256'), 'hex');
  UPDATE attempt_recoveries r
     SET state = 'recovered', recovered_at = now(),
         revenue_cents = COALESCE(r.revenue_cents, (
           SELECT tp.base_price_cents FROM checkout_attempts a
           JOIN tenant_products tp ON tp.tenant_id = a.tenant_id AND tp.sku = a.plan
           WHERE a.id = r.attempt_ref))
   WHERE r.tenant_id = NEW.tenant_id AND r.mode = NEW.mode AND r.user_ref = v_ref
     AND r.state IN ('messaged', 'clicked');
  RETURN NEW;
END; $$;
DROP TRIGGER IF EXISTS recovery_close_on_subscribe_t ON public.subscriptions;
CREATE TRIGGER recovery_close_on_subscribe_t
  AFTER INSERT OR UPDATE OF status ON public.subscriptions
  FOR EACH ROW EXECUTE FUNCTION public.recovery_close_on_subscribe();
