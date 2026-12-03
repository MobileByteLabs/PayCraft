// supabase/functions/billing-dunning/index.ts
//
// POST /functions/v1/billing-dunning[?now=ISO] — the hourly dunning job (migration 233, pg_cron
// paycraft_billing_dunning): every OPEN billing issue whose deadline has passed is cancelled at the provider with the
// tenant's own PSP key, resolved `cancelled`, and the subscriber is emailed that the subscription ended and they are
// on the Free plan. The entitlement itself flips through the provider's own `subscription.deleted` webhook.
//
// Service role only (the cron job, or an operator / test harness): `now` moves the clock. Stripe is the only
// provider with a cancel path here today; other providers' issues are reported in `skipped` and stay open.
// 200 { ok, at, due, cancelled, failed[], skipped[] } · 400 bad now · 401 not the service role · 500 with the error.

import { createClient } from "https://esm.sh/@supabase/supabase-js@2.106.1"
import { type BillingIssue, cancelStripeSubscription, runDunning, supabaseIssueStore } from "../_shared/billing-issues.ts"
import { sendEmail } from "../_shared/email.ts"
import { ready as knobsReady } from "../_shared/rconfig.ts"

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } })

/** The gateway has verified the JWT; this checks it is the service role, not the public anon key. */
function isServiceRole(req: Request): boolean {
  const jwt = (req.headers.get("Authorization") ?? "").replace(/^Bearer\s+/i, "")
  try {
    const payload = JSON.parse(atob(jwt.split(".")[1].replace(/-/g, "+").replace(/_/g, "/")))
    return payload?.role === "service_role"
  } catch {
    return false
  }
}

export async function handleBillingDunning(req: Request): Promise<Response> {
  if (req.method !== "POST" && req.method !== "GET") return json(405, { error: "method_not_allowed" })
  if (!isServiceRole(req)) return json(401, { error: "service_role_required" })
  const rawNow = new URL(req.url).searchParams.get("now")
  const now = rawNow ? new Date(Date.parse(rawNow)) : new Date()
  if (Number.isNaN(now.getTime())) return json(400, { error: "bad_now", detail: "now must be an ISO-8601 instant" })

  const db = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, {
    auth: { persistSession: false, autoRefreshToken: false },
  })
  const skipped: string[] = []
  try {
    await knobsReady()
    const result = await runDunning(supabaseIssueStore(db), {
      now: () => now,
      sendEmail,
      cancelAtProvider: async (issue: BillingIssue) => {
        if (issue.provider !== "stripe") { skipped.push(`${issue.provider}:${issue.provider_subscription_id}`); return false }
        const { data } = await db.rpc("tenant_psp_credential_resolve", { p_tenant_id: issue.tenant_id, p_provider: "stripe", p_mode: issue.mode }).single()
        const key = (data as { secret_key?: string } | null)?.secret_key
        if (!key) { console.error(`[billing-dunning] no stripe ${issue.mode} key for tenant ${issue.tenant_id}`); return false }
        return cancelStripeSubscription(key, issue.provider_subscription_id)
      },
    })
    console.log(`[billing-dunning] at=${now.toISOString()} ${JSON.stringify({ ...result, skipped })}`)
    return json(200, { ok: true, at: now.toISOString(), ...result, skipped })
  } catch (e) {
    console.error("[billing-dunning] failed:", (e as Error).message)
    return json(500, { ok: false, error: (e as Error).message })
  }
}

// CONFIG_SKIP_SERVE mirrors the /config test harness: importing this module must not bind a port.
if (!Deno.env.get("CONFIG_SKIP_SERVE")) {
  Deno.serve(handleBillingDunning)
}
