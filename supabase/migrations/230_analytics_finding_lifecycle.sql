-- 230_analytics_finding_lifecycle.sql
--
-- The AI audit's findings (216) had three states: open → fixed | dismissed. That can't say a fix is under way, or
-- tell a shipped fix from one the data has confirmed. The lifecycle is now:
--
--   suggested    found, nobody has started it                 (was `open`)
--   in_progress  someone is working on it
--   implemented  the fix shipped                              (was `fixed`)
--   verified     the data since the fix confirms it worked
--   dismissed    won't do, with the reason
--
-- `open` and `fixed` stay accepted as inputs (the command and API keys already send them) and map to the new names.
-- A re-run of the digest refreshes a finding's evidence while it is suggested or in progress, and leaves an
-- implemented / verified / dismissed one as it is. Dashboard admins can now move a finding themselves
-- (analytics_finding_set_status); writes otherwise stay service-role only.

ALTER TABLE public.analytics_findings DROP CONSTRAINT IF EXISTS analytics_findings_status_check;
UPDATE public.analytics_findings SET status = 'suggested' WHERE status = 'open';
UPDATE public.analytics_findings SET status = 'implemented' WHERE status = 'fixed';
ALTER TABLE public.analytics_findings ALTER COLUMN status SET DEFAULT 'suggested';
ALTER TABLE public.analytics_findings ADD CONSTRAINT analytics_findings_status_check
  CHECK (status IN ('suggested', 'in_progress', 'implemented', 'verified', 'dismissed'));
-- When the status last changed (fixed_at stays the time it was implemented / verified / dismissed).
ALTER TABLE public.analytics_findings ADD COLUMN IF NOT EXISTS status_changed_at TIMESTAMPTZ;
UPDATE public.analytics_findings SET status_changed_at = COALESCE(fixed_at, updated_at) WHERE status_changed_at IS NULL;

-- `open` → suggested, `fixed` → implemented; anything else must be a lifecycle status.
CREATE OR REPLACE FUNCTION public.analytics_finding_status(p_status TEXT) RETURNS TEXT
LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE p_status WHEN 'open' THEN 'suggested' WHEN 'fixed' THEN 'implemented' ELSE p_status END
$$;

CREATE OR REPLACE FUNCTION public.analytics_finding_upsert(
  p_tenant_id UUID, p_kind TEXT, p_severity TEXT, p_title TEXT, p_summary TEXT, p_evidence JSONB,
  p_proposed_fix TEXT, p_source TEXT, p_window_start DATE, p_window_end DATE
) RETURNS UUID
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE v_id UUID;
BEGIN
  INSERT INTO analytics_findings (tenant_id, kind, severity, title, summary, evidence, proposed_fix, source,
                                  window_start, window_end, status_changed_at)
  VALUES (p_tenant_id, p_kind, p_severity, left(p_title, 200), left(p_summary, 2000), COALESCE(p_evidence, '{}'::jsonb),
          left(p_proposed_fix, 2000), p_source, p_window_start, p_window_end, now())
  ON CONFLICT (tenant_id, kind, window_start) DO UPDATE
     SET severity = EXCLUDED.severity, title = EXCLUDED.title, summary = EXCLUDED.summary,
         evidence = EXCLUDED.evidence, proposed_fix = EXCLUDED.proposed_fix, source = EXCLUDED.source,
         window_end = EXCLUDED.window_end, updated_at = now()
   WHERE analytics_findings.status IN ('suggested', 'in_progress')
  RETURNING id INTO v_id;
  IF v_id IS NULL THEN  -- the existing row is implemented / verified / dismissed: leave it as it is
    SELECT id INTO v_id FROM analytics_findings
     WHERE tenant_id = p_tenant_id AND kind = p_kind AND window_start = p_window_start;
  END IF;
  RETURN v_id;
END; $$;

-- Move one of [p_tenant_id]'s findings to [p_status] with a note. Returns whether it was that tenant's finding: the
-- service role runs this for an API caller, and a caller's key must never reach another app's findings.
CREATE OR REPLACE FUNCTION public.analytics_finding_resolve(p_tenant_id UUID, p_id UUID, p_status TEXT, p_note TEXT)
RETURNS BOOLEAN
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE v_status TEXT := analytics_finding_status(p_status);
BEGIN
  IF v_status IS NULL OR v_status NOT IN ('suggested', 'in_progress', 'implemented', 'verified', 'dismissed') THEN
    RAISE EXCEPTION 'analytics_finding_resolve: status must be suggested, in_progress, implemented, verified or dismissed'
      USING ERRCODE = '22023';
  END IF;
  UPDATE analytics_findings
     SET status = v_status,
         fixed_note = COALESCE(NULLIF(left(btrim(COALESCE(p_note, '')), 2000), ''), fixed_note),
         fixed_at = CASE WHEN v_status IN ('suggested', 'in_progress') THEN NULL
                         WHEN status = v_status THEN fixed_at ELSE now() END,
         status_changed_at = CASE WHEN status = v_status THEN status_changed_at ELSE now() END,
         updated_at = now()
   WHERE id = p_id AND tenant_id = p_tenant_id;
  RETURN FOUND;
END; $$;

-- The dashboard's own status control: a tenant admin moves a finding of their app. Implemented, verified and
-- dismissed need a note saying what was done (or why not), like the API.
CREATE OR REPLACE FUNCTION public.analytics_finding_set_status(p_id UUID, p_status TEXT, p_note TEXT)
RETURNS TEXT
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_tenant UUID;
  v_status TEXT := analytics_finding_status(p_status);
BEGIN
  SELECT tenant_id INTO v_tenant FROM analytics_findings WHERE id = p_id;
  IF v_tenant IS NULL
     OR NOT EXISTS (SELECT 1 FROM tenant_admins ta WHERE ta.tenant_id = v_tenant AND ta.user_id = auth.uid()) THEN
    RAISE EXCEPTION 'forbidden' USING ERRCODE = '42501';
  END IF;
  IF v_status IN ('implemented', 'verified', 'dismissed') AND btrim(COALESCE(p_note, '')) = ''
     AND NOT EXISTS (SELECT 1 FROM analytics_findings WHERE id = p_id AND btrim(COALESCE(fixed_note, '')) <> '') THEN
    RAISE EXCEPTION 'note_required: say what was done (or why it was dismissed)' USING ERRCODE = '22023';
  END IF;
  PERFORM analytics_finding_resolve(v_tenant, p_id, v_status, p_note);
  RETURN v_status;
END; $$;

REVOKE ALL ON FUNCTION public.analytics_finding_status(TEXT) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.analytics_finding_upsert(UUID, TEXT, TEXT, TEXT, TEXT, JSONB, TEXT, TEXT, DATE, DATE) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.analytics_finding_resolve(UUID, UUID, TEXT, TEXT) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.analytics_finding_set_status(UUID, TEXT, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.analytics_finding_status(TEXT) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.analytics_finding_upsert(UUID, TEXT, TEXT, TEXT, TEXT, JSONB, TEXT, TEXT, DATE, DATE) TO service_role;
GRANT EXECUTE ON FUNCTION public.analytics_finding_resolve(UUID, UUID, TEXT, TEXT) TO service_role;
GRANT EXECUTE ON FUNCTION public.analytics_finding_set_status(UUID, TEXT, TEXT) TO authenticated, service_role;
