-- 246 — grant_comp_subscription: a tenant's SERVER may grant a COMPLIMENTARY subscription (scope subscribers:write).
--
-- THE GAP THIS FILLS
-- change-plan / cancel (237) only act on an ALREADY-ACTIVE subscription, and every other path to premium
-- requires a completed provider checkout. There was no way to COMP a user — to give an owner, a beta tester,
-- a support case, a team member or a giveaway winner full premium WITHOUT a payment. This adds the server door:
--   POST /v1/subscribers/grant  { email, plan?, mode?, days? }   → dashboard Management API, scope subscribers:write
--
-- A comp is provider-agnostic internal state (provider = 'comp'). It writes the SAME two rows a real paid
-- checkout produces, so EVERY premium read path agrees — no "premium on the app but 'none' in the dashboard":
--   1. an active `subscriptions` row       → is_premium's first EXISTS clause (016/203/240), get_subscription,
--                                             has_active_subscription, and the dashboard Subscribers list.
--   2. an `entitlement_records` row keyed   → _store_entitlement_premium_in_mode (203, app_user_id = email for the
--      on app_user_id = email               web/PSP path), get_entitlements, and the dashboard ENTITLEMENT column.
--
-- Mode-correct (203's fix): a 'test' grant writes is_sandbox=true and never makes a LIVE device premium, and
-- vice-versa. Idempotent: re-granting the same (tenant, email, mode) EXTENDS the period on the existing rows
-- rather than duplicating them. service_role only — a pcsk_ key is a server secret, the route re-verifies scope.

CREATE OR REPLACE FUNCTION public.grant_comp_subscription(
    p_tenant_id  UUID,
    p_email      TEXT,
    p_plan       TEXT DEFAULT 'premium-yearly',
    p_mode       TEXT DEFAULT 'live',
    p_days       INT  DEFAULT 365
) RETURNS JSONB
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $$
DECLARE
    v_email   TEXT        := lower(trim(p_email));
    v_plan    TEXT        := trim(p_plan);
    v_until   TIMESTAMPTZ := now() + make_interval(days => greatest(coalesce(p_days, 365), 1));
    v_sandbox BOOLEAN     := (p_mode = 'test');
    v_txn     TEXT        := 'comp_' || p_tenant_id::text || '_' || v_email;
    v_sub_id  UUID;
BEGIN
    IF v_email = '' OR position('@' IN v_email) = 0 THEN RAISE EXCEPTION 'invalid_email'; END IF;
    IF p_mode NOT IN ('live', 'test')                THEN RAISE EXCEPTION 'invalid_mode';  END IF;
    IF coalesce(v_plan, '') = ''                     THEN RAISE EXCEPTION 'invalid_plan';  END IF;

    -- 1. subscriptions row (is_premium's first clause). Find-then-write on (email, tenant) — the UNIQUE key
    --    is the expression index (COALESCE(tenant_id, …), email), which is MODE-AGNOSTIC: there is at most
    --    ONE subscription row per (tenant, email). So we must NOT filter the find by mode (a live grant for a
    --    user who already has a test row would otherwise miss it and collide on insert) — we find the single
    --    row and set its mode. This matches the web PSP webhook's own find-then-write (subscription-handler.ts).
    SELECT id INTO v_sub_id
      FROM subscriptions
     WHERE email = v_email
       AND (tenant_id IS NOT DISTINCT FROM p_tenant_id)
     ORDER BY current_period_end DESC NULLS LAST
     LIMIT 1;

    IF v_sub_id IS NOT NULL THEN
        UPDATE subscriptions SET
            provider                 = 'comp',
            plan                     = v_plan,
            status                   = 'active',
            mode                     = p_mode,
            current_period_start     = now(),
            current_period_end       = v_until,
            cancel_at_period_end     = false,
            provider_subscription_id = COALESCE(provider_subscription_id, v_txn),
            updated_at               = now()
        WHERE id = v_sub_id;
    ELSE
        INSERT INTO subscriptions (email, provider, provider_subscription_id, plan, status, mode,
                                   current_period_start, current_period_end, tenant_id)
        VALUES (v_email, 'comp', v_txn, v_plan, 'active', p_mode, now(), v_until, p_tenant_id)
        RETURNING id INTO v_sub_id;
    END IF;

    -- 2. entitlement_records row (web/PSP key = email; unique on (provider, stable_txn_id)).
    INSERT INTO entitlement_records (app_user_id, tenant_id, provider, product_id, stable_txn_id,
                                     canonical_state, expires_at, will_renew, is_sandbox, latest_event_ts,
                                     raw_store_state)
    VALUES (v_email, p_tenant_id, 'comp', v_plan, v_txn,
            'active', v_until, false, v_sandbox, now(),
            jsonb_build_object('comp', true, 'granted_at', now(), 'mode', p_mode))
    ON CONFLICT (provider, stable_txn_id) DO UPDATE SET
            product_id      = excluded.product_id,
            canonical_state = 'active',
            expires_at      = excluded.expires_at,
            will_renew      = false,
            is_sandbox      = excluded.is_sandbox,
            latest_event_ts = now(),
            raw_store_state = excluded.raw_store_state,
            updated_at      = now();

    RETURN jsonb_build_object(
        'subscription_id',    v_sub_id,
        'email',              v_email,
        'plan',               v_plan,
        'mode',               p_mode,
        'provider',           'comp',
        'status',             'active',
        'current_period_end', v_until
    );
END;
$$;

REVOKE EXECUTE ON FUNCTION public.grant_comp_subscription(UUID, TEXT, TEXT, TEXT, INT) FROM PUBLIC, anon, authenticated;
GRANT  EXECUTE ON FUNCTION public.grant_comp_subscription(UUID, TEXT, TEXT, TEXT, INT) TO service_role;

COMMENT ON FUNCTION public.grant_comp_subscription(UUID, TEXT, TEXT, TEXT, INT) IS
  'Grant a complimentary subscription (provider=comp) by tenant+email: writes the same active subscriptions + '
  'entitlement_records rows a paid checkout would, so is_premium / get_subscription / get_entitlements / the '
  'dashboard all agree. Idempotent per (tenant,email,mode). 246 — pcsk_ subscribers:write via POST /v1/subscribers/grant.';
