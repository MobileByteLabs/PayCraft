-- 245 — on-demand ("this week so far") AI insights alongside the Monday weekly run.
--
-- THE GAP
-- 212's attempt_insights ledger is keyed UNIQUE (tenant_id, week_start) and attempt_insights_reserve dedupes on
-- it, so the dashboard's "run this week's insight now" button (dashboard/app/api/ai/insight-now) could only ever
-- ask for a COMPLETE ISO week — and the Monday 09:00 cron has already recorded the last complete week, so mid-week
-- the button returned `already_recorded` and produced nothing. The owner wants THIS week's numbers so far, which
-- is a run over [this Monday, now) whose week_start is this Monday — the same week_start next Monday's cron will
-- use for the complete week. One UNIQUE row cannot hold both.
--
-- WHAT THIS ADDS
--   · attempt_insights.on_demand BOOLEAN DEFAULT false — false = the weekly cron row, true = an owner's
--     "week so far" run. The UNIQUE key becomes (tenant_id, week_start, on_demand): a partial run and the eventual
--     complete run for the same ISO week coexist as two rows, while a second click the same week still dedupes.
--   · attempt_insights_reserve gains p_on_demand (default false): dedupe, the 30-minute crashed-run reclaim and the
--     insert are all scoped to that flag. Budget enforcement is UNCHANGED — an on-demand run spends from the same
--     monthly budget, atomically, exactly like the weekly one (it is a real model call).
--   · attempt_insights_due only counts WEEKLY rows (on_demand = false) when deciding whether a week is already done,
--     so an owner's mid-week on-demand run never suppresses that week's Monday cron, and vice versa.
--
-- Idempotent: ADD COLUMN IF NOT EXISTS, constraint swap guarded by pg_constraint, CREATE OR REPLACE / DROP+CREATE.

-- ── 1. The flag ───────────────────────────────────────────────────────────────────────────────────────
ALTER TABLE public.attempt_insights ADD COLUMN IF NOT EXISTS on_demand BOOLEAN NOT NULL DEFAULT false;

-- ── 2. Widen the uniqueness: one weekly row + one on-demand row per (tenant, ISO week) ──────────────────
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'attempt_insights_tenant_id_week_start_key') THEN
    ALTER TABLE public.attempt_insights DROP CONSTRAINT attempt_insights_tenant_id_week_start_key;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'attempt_insights_tenant_week_kind_key') THEN
    ALTER TABLE public.attempt_insights
      ADD CONSTRAINT attempt_insights_tenant_week_kind_key UNIQUE (tenant_id, week_start, on_demand);
  END IF;
END $$;

-- ── 3. Reserve, now kind-aware ──────────────────────────────────────────────────────────────────────────
-- The 212 signature (no p_on_demand) is dropped so the 5-arg call cannot resolve ambiguously against the new one.
DROP FUNCTION IF EXISTS public.attempt_insights_reserve(UUID, DATE, TEXT, NUMERIC, TIMESTAMPTZ);
CREATE OR REPLACE FUNCTION public.attempt_insights_reserve(
  p_tenant_id   UUID,
  p_week_start  DATE,
  p_model       TEXT,
  p_reserve_usd NUMERIC,
  p_now         TIMESTAMPTZ DEFAULT now(),
  p_on_demand   BOOLEAN     DEFAULT false
) RETURNS JSONB
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_budget NUMERIC;
  v_spent  NUMERIC;
  v_id     UUID;
BEGIN
  IF auth.role() IS DISTINCT FROM 'service_role' THEN
    RAISE EXCEPTION 'forbidden' USING ERRCODE = '42501';
  END IF;
  IF p_reserve_usd IS NULL OR p_reserve_usd < 0 THEN
    RAISE EXCEPTION 'reserve_invalid: %', p_reserve_usd USING ERRCODE = '22023';
  END IF;
  IF p_week_start IS NULL OR extract(isodow FROM p_week_start) <> 1 THEN
    RAISE EXCEPTION 'week_start_not_monday: %', p_week_start USING ERRCODE = '22023';
  END IF;
  -- One budget decision per tenant at a time (both kinds share the budget): the spend read and the insert are one
  -- critical section. The lock key is the tenant only, so a weekly and an on-demand run cannot both spend the last
  -- of a budget.
  PERFORM pg_advisory_xact_lock(hashtextextended('attempt_insights:' || p_tenant_id::text, 0));

  SELECT t.ai_insights_budget_usd INTO v_budget FROM tenants t WHERE t.id = p_tenant_id;
  IF NOT FOUND THEN RETURN jsonb_build_object('id', NULL, 'reason', 'tenant_not_found'); END IF;

  DELETE FROM attempt_insights
   WHERE tenant_id = p_tenant_id AND week_start = p_week_start AND on_demand = p_on_demand AND status = 'reserved'
     AND created_at < p_now - interval '30 minutes';
  IF EXISTS (SELECT 1 FROM attempt_insights
              WHERE tenant_id = p_tenant_id AND week_start = p_week_start AND on_demand = p_on_demand) THEN
    RETURN jsonb_build_object('id', NULL, 'reason', 'already_recorded');
  END IF;

  v_spent := attempt_insights_month_spend_usd(p_tenant_id, p_now);
  IF v_spent + p_reserve_usd > v_budget THEN
    RETURN jsonb_build_object('id', NULL, 'reason', 'budget_exhausted', 'spent_usd', v_spent, 'budget_usd', v_budget,
                              'needed_usd', p_reserve_usd);
  END IF;

  INSERT INTO attempt_insights (tenant_id, week_start, status, model, cost_usd, created_at, on_demand)
  VALUES (p_tenant_id, p_week_start, 'reserved', p_model, p_reserve_usd, p_now, p_on_demand)
  RETURNING id INTO v_id;
  RETURN jsonb_build_object('id', v_id, 'spent_usd', v_spent, 'budget_usd', v_budget);
END;
$$;
REVOKE ALL ON FUNCTION public.attempt_insights_reserve(UUID, DATE, TEXT, NUMERIC, TIMESTAMPTZ, BOOLEAN) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.attempt_insights_reserve(UUID, DATE, TEXT, NUMERIC, TIMESTAMPTZ, BOOLEAN) TO service_role;

-- ── 4. Dueness ignores on-demand rows ──────────────────────────────────────────────────────────────────
-- A week is "already summarised" only when its WEEKLY row exists; an owner's on-demand run for the same week must
-- not stop the Monday cron, and the cron's completion must not stop a later on-demand run (reserve dedupes that).
CREATE OR REPLACE FUNCTION public.attempt_insights_due(p_week_start DATE, p_since TIMESTAMPTZ, p_until TIMESTAMPTZ)
RETURNS TABLE (tenant_id UUID, budget_usd NUMERIC, model TEXT)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public AS $$
BEGIN
  IF auth.role() IS DISTINCT FROM 'service_role' THEN
    RAISE EXCEPTION 'forbidden' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
  SELECT t.id, t.ai_insights_budget_usd, t.ai_insights_model
  FROM tenants t
  WHERE t.ai_insights_budget_usd > 0
    AND EXISTS (SELECT 1 FROM checkout_attempts c
                 WHERE c.tenant_id = t.id AND c.mode = 'live' AND c.occurred_at >= p_since AND c.occurred_at < p_until)
    AND NOT EXISTS (SELECT 1 FROM attempt_insights i
                     WHERE i.tenant_id = t.id AND i.week_start = p_week_start
                       AND i.on_demand = false AND i.status <> 'reserved')
  ORDER BY t.id;
END;
$$;
REVOKE ALL ON FUNCTION public.attempt_insights_due(DATE, TIMESTAMPTZ, TIMESTAMPTZ) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.attempt_insights_due(DATE, TIMESTAMPTZ, TIMESTAMPTZ) TO service_role;
