import { withApiKey } from "@/lib/api-v1-helpers"
import { auditApiAction } from "@/lib/api-key-auth"
import { NextResponse } from "next/server"

export const dynamic = "force-dynamic"

/**
 * POST /v1/subscribers/grant — grant a COMPLIMENTARY subscription by email (scope `subscribers:write`, migration 243).
 * Body `{ email, plan?, mode?, days? }` (plan defaults `premium-yearly`, mode `live`, days 365).
 *
 * The gap it fills: change-plan / cancel (237) only act on an ALREADY-ACTIVE subscription, and every other route to
 * premium needs a completed provider checkout — there was no way to comp a user (owner, beta tester, support case,
 * team member, giveaway winner) without a payment. This has NO provider/checkout step: `grant_comp_subscription`
 * writes the SAME active `subscriptions` + `entitlement_records` rows a real paid checkout would (provider `comp`),
 * so the user reads premium across EVERY path — is_premium, get_subscription, get_entitlements and the dashboard.
 * Idempotent per (tenant, email, mode): a re-grant extends the period rather than duplicating rows.
 *
 * The route authenticates the `pcsk_` key for `subscribers:write` and calls the service-role RPC directly (no edge
 * function — a comp is pure internal state, unlike change/cancel which must reach the provider).
 * → 200 `{ subscription_id, email, plan, mode, provider, status, current_period_end }`.
 */
export async function POST(req: Request) {
  return withApiKey(req, "subscribers:write", async (ctx) => {
    const body = (await req.json().catch(() => null)) as
      | { email?: unknown; plan?: unknown; mode?: unknown; days?: unknown }
      | null

    const email = typeof body?.email === "string" ? body.email.trim() : ""
    if (!email || !email.includes("@")) return NextResponse.json({ error: "invalid_email" }, { status: 400 })

    const plan = typeof body?.plan === "string" && body.plan.trim() ? body.plan.trim() : "premium-yearly"

    const mode = body?.mode ?? "live"
    if (mode !== "live" && mode !== "test") return NextResponse.json({ error: "invalid_mode" }, { status: 400 })

    const days =
      typeof body?.days === "number" && Number.isFinite(body.days) && body.days > 0 ? Math.floor(body.days) : 365

    const { data, error } = await ctx.admin.rpc("grant_comp_subscription", {
      p_tenant_id: ctx.tenantId,
      p_email: email,
      p_plan: plan,
      p_mode: mode,
      p_days: days,
    })
    if (error) return NextResponse.json({ error: "grant_failed", detail: error.message }, { status: 500 })

    await auditApiAction(ctx, "subscriber.grant_comp", `subscriber:${mode}:${email.toLowerCase()}→${plan} (comp)`)
    return NextResponse.json(data, { status: 200 })
  })
}
