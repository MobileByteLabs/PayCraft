-- 233 — billing issues: a failed renewal / trial-conversion charge becomes a tracked case the end user is TOLD
-- about, with a dunning deadline after which PayCraft ends the subscription itself.
--
-- THE GAP (live, 2026-12-02: a Reels Downloader trial whose first Stripe charge failed)
-- `subscription.updated → past_due` already removes access (canonical_state on_billing_retry is not entitled), so
-- the user silently lands on Free. Nothing records WHY, nothing tells the user, nothing tells the owner, and the
-- subscription only ends when the tenant's Stripe dunning settings say so. `invoice.payment_failed` is ignored.
--
-- WHAT THIS ADDS
--   1. billing_issues — one open row per (provider, subscription) while a charge is failing: the invoice link the
--      user pays at, when it first failed, the deadline (now + the rconfig knob billing_dunning_window_days,
--      default 3), and how it ended: recovered (a retry paid), cancelled (PayCraft cancelled at the deadline, or at
--      once when the window is 0) or provider_ended (Stripe ended it first).
--   2. get_billing_issue(p_server_token, p_api_key) — the SDK asks it when the device is NOT premium, so the app
--      can show "Payment failed. Update your card to keep Pro." instead of a bare Free state. Same identity rule as
--      get_subscription (155): the device token's email / subject, scoped to the key's tenant and the device's mode.
--   3. 'billing_issue' as an owner alert kind (tenant_alerts CHECK). It is always on: tenant_alert_record's CASE
--      falls to ELSE TRUE for a kind without a prefs column, which is the behaviour wanted for a payment problem.
--   4. pg_cron paycraft_billing_dunning, hourly — POSTs the billing-dunning Edge Function, which cancels every open
--      issue past its deadline at the provider and marks it cancelled.
--
-- Idempotent: IF NOT EXISTS everywhere; cron.schedule replaces a job of the same name.

-- ── 1. billing_issues ───────────────────────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.billing_issues (
  id                        UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id                 UUID        NOT NULL REFERENCES public.tenants(id) ON DELETE CASCADE,
  provider                  TEXT        NOT NULL,
  provider_subscription_id  TEXT        NOT NULL,
  email                     TEXT,                                   -- who to tell (lower-cased)
  plan                      TEXT,                                   -- the sku, for the message
  mode                      TEXT        NOT NULL DEFAULT 'live' CHECK (mode IN ('live', 'test')),
  hosted_invoice_url        TEXT,                                   -- where the user fixes the card (Stripe hosted invoice)
  failure_count             INT         NOT NULL DEFAULT 1,
  first_failed_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_failed_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
  resolve_by                TIMESTAMPTZ NOT NULL,                   -- the dunning deadline
  user_notified_at          TIMESTAMPTZ,                            -- "payment failed" email sent
  ended_notified_at         TIMESTAMPTZ,                            -- "subscription ended" email sent
  resolved_at               TIMESTAMPTZ,
  outcome                   TEXT        CHECK (outcome IS NULL OR outcome IN ('recovered', 'cancelled', 'provider_ended')),
  created_at                TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at                TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT billing_issues_resolution CHECK ((resolved_at IS NULL) = (outcome IS NULL))
);
-- One OPEN issue per subscription; a resolved one may be followed by a new open one next cycle.
CREATE UNIQUE INDEX IF NOT EXISTS billing_issues_open_uq
  ON public.billing_issues (provider, provider_subscription_id) WHERE resolved_at IS NULL;
CREATE INDEX IF NOT EXISTS billing_issues_due_idx
  ON public.billing_issues (resolve_by) WHERE resolved_at IS NULL;
CREATE INDEX IF NOT EXISTS billing_issues_email_idx
  ON public.billing_issues (tenant_id, email) WHERE resolved_at IS NULL;

ALTER TABLE public.billing_issues ENABLE ROW LEVEL SECURITY;
-- Owners / admins / viewers of the app read its issues (dashboard); writes are the server's only.
DROP POLICY IF EXISTS billing_issues_member_read ON public.billing_issues;
CREATE POLICY billing_issues_member_read ON public.billing_issues FOR SELECT TO authenticated
  USING (EXISTS (SELECT 1 FROM public.tenant_admins a WHERE a.tenant_id = billing_issues.tenant_id AND a.user_id = auth.uid()));
REVOKE ALL ON public.billing_issues FROM PUBLIC, anon;
GRANT SELECT ON public.billing_issues TO authenticated;
GRANT ALL ON public.billing_issues TO service_role;

-- ── 2. get_billing_issue — what the SDK shows a non-premium device ───────────────────────────────────────
CREATE OR REPLACE FUNCTION public.get_billing_issue(
    p_server_token TEXT,
    p_api_key      TEXT DEFAULT NULL
)
RETURNS TABLE (
    provider            TEXT,
    plan                TEXT,
    hosted_invoice_url  TEXT,
    first_failed_at     TIMESTAMPTZ,
    resolve_by          TIMESTAMPTZ,
    failure_count       INT
)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_tenant_id UUID;
    v_email     TEXT;
    v_mode      TEXT;
    v_subject   UUID;
BEGIN
    v_tenant_id := resolve_tenant(p_api_key);

    SELECT d.email, d.mode, d.subject_id INTO v_email, v_mode, v_subject
    FROM registered_devices d
    WHERE d.device_token = p_server_token
      AND d.is_active = true
      AND (d.tenant_id IS NOT DISTINCT FROM v_tenant_id);
    IF v_email IS NULL THEN RETURN; END IF;

    RETURN QUERY
        SELECT b.provider, b.plan, b.hosted_invoice_url, b.first_failed_at, b.resolve_by, b.failure_count
        FROM billing_issues b
        WHERE b.resolved_at IS NULL
          AND b.mode = COALESCE(v_mode, 'live')
          AND (b.tenant_id IS NOT DISTINCT FROM v_tenant_id)
          AND (b.email = lower(v_email)
               OR (v_subject IS NOT NULL AND b.provider_subscription_id IN (
                     SELECT s.provider_subscription_id FROM subscriptions s WHERE s.subject_id = v_subject)))
        ORDER BY b.last_failed_at DESC
        LIMIT 1;
END;
$$;
REVOKE ALL ON FUNCTION public.get_billing_issue(TEXT, TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.get_billing_issue(TEXT, TEXT) TO anon, authenticated, service_role;

-- ── 3. The owner alert kind ─────────────────────────────────────────────────────────────────────────────
ALTER TABLE public.tenant_alerts DROP CONSTRAINT IF EXISTS tenant_alerts_shape;
ALTER TABLE public.tenant_alerts ADD CONSTRAINT tenant_alerts_shape CHECK (
      kind IN ('paid_not_granted', 'webhook_sig_fail', 'webhook_proc_fail', 'failure_rate_spike',
               'abandon_digest', 'decline_digest', 'limit_warn', 'limit_hit', 'webhook_fail', 'sub_expiry',
               'ai_insight', 'channel_test', 'release_regression', 'sign_in_failing', 'paywall_silent',
               'billing_issue')
  AND severity IN ('critical', 'digest')
  AND length(dedupe_key) BETWEEN 1 AND 200
  AND length(title) BETWEEN 1 AND 200
  AND length(body) <= 4000
);

-- ── 4. The dunning job ──────────────────────────────────────────────────────────────────────────────────
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pg_cron') THEN
    PERFORM cron.schedule('paycraft_billing_dunning', '23 * * * *',
      $cron$ SELECT paycraft_function_post('billing-dunning'); $cron$);
  END IF;
END $$;
