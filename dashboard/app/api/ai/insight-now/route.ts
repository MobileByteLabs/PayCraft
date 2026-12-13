import { NextRequest, NextResponse } from "next/server"
import { createClient } from "@/lib/supabase-server"
import { requireTenant } from "@/lib/tenant"

export const dynamic = "force-dynamic"

/**
 * POST /api/ai/insight-now — run THIS WEEK's AI insight for the current app now (scope=current: this Monday →
 * now), instead of waiting for the Monday 09:00 UTC cron, which only ever summarises the last COMPLETE week.
 * Owner/admin only: it spends the app's AI budget. The function dedupes one on-demand insight per ISO week
 * (migration 245), so this can't be spammed — a second call the same week finds it already recorded and spends
 * nothing — and it never collides with or suppresses that week's eventual complete (cron) insight. The result
 * lands in the alerts inbox (kind ai_insight, titled "… (week so far)") exactly like the weekly one.
 */
export async function POST(_req: NextRequest) {
  const { tenant, userId } = await requireTenant()
  const supabase = createClient()

  const { data: membership } = await supabase
    .from("tenant_admins")
    .select("role")
    .eq("tenant_id", tenant.id)
    .eq("user_id", userId)
    .maybeSingle()
  if (!membership || !["owner", "admin"].includes(membership.role)) {
    return NextResponse.json({ error: "Only an owner or admin of this app can run an insight." }, { status: 403 })
  }

  const base = process.env.NEXT_PUBLIC_SUPABASE_URL
  const serviceRole = process.env.SUPABASE_SERVICE_ROLE_KEY
  if (!base || !serviceRole) {
    return NextResponse.json({ error: "server not configured" }, { status: 500 })
  }

  // The function authenticates the service role itself and limits the run to this one app; the weekly dedupe is
  // the rate-limit. Its own shape is surfaced as-is (503 anthropic_key_missing, 500 a tenant failed, 200 ok …).
  const res = await fetch(`${base}/functions/v1/attempt-insights?tenant_id=${encodeURIComponent(tenant.id)}&scope=current`, {
    method: "POST",
    headers: { Authorization: `Bearer ${serviceRole}`, "Content-Type": "application/json" },
  })
  const body = await res.json().catch(() => ({}))
  return NextResponse.json(
    body && typeof body === "object" ? body : { error: `insight run failed (${res.status})` },
    { status: res.status },
  )
}
