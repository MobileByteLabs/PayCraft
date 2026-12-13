// supabase/functions/attempt-insights/handler.ts
//
// POST /functions/v1/attempt-insights[?now=ISO][&tenant_id=UUID][&scope=previous|current] — the AI insight run
// (engine.ts). Called by 211's `paycraft_attempt_insights` pg_cron job (Monday 09:00 UTC) through
// attempt_insights_dispatch() (migration 212), or by an operator holding the service-role key: `now` moves the
// clock the window is measured on, `tenant_id` limits the run to one app, and `scope` picks the window —
// `previous` (default) is the last COMPLETE ISO week (the cron), `current` is THIS week so far (the dashboard's
// "run this week's insight now" button, recorded as an on_demand row per migration 245).
//
// The model key is the org-level vault alias `mbs-claude-api-key-1`, set as the function secret
// ANTHROPIC_API_KEY (`supabase secrets set`). Without it the run refuses with 503 `anthropic_key_missing`
// BEFORE touching the database: nothing is reserved, nothing is spent, and the next weekly tick simply asks again
// — a missing key is an onboarding step, never a crash loop.
//
// 200 { ok: true, week, due, stored, delivered, spent_usd, skipped[], errors[] } · 400 bad now / tenant_id ·
// 401 not the service role · 405 · 500 { ok: false, … } when any tenant failed (the others still ran) ·
// 503 anthropic_key_missing.

import type { ChannelDeps } from "../_shared/alert-channels.ts"
import { type LlmClient, type RunDeps, runInsights } from "./engine.ts"
import { ga4WeekForTenant } from "../_shared/ga4-report.ts"

// deno-lint-ignore no-explicit-any
type Any = any

export interface HandlerDeps {
  env: (name: string) => string | undefined
  /** The service-role database client. Built only after the request is authorised and the key is present. */
  db: () => Any
  /** The model client for this API key. */
  llm: (apiKey: string) => LlmClient
  channelDeps?: ChannelDeps
  /** The tenant's GA4 week, read with PAYCRAFT_GA4_SA_JSON (paycraft-ga4-analytics-audit); default: the real reader. */
  ga4?: RunDeps["ga4"]
}

/**
 * The real GA4 reader for the digest: the tenant's verified connection (tenant_ga4_connections, its own streams)
 * and PayCraft's org service account. No account, no connection or a GA4 error → null, and the note goes on.
 */
export function ga4FromConnections(db: Any, env: (name: string) => string | undefined): NonNullable<RunDeps["ga4"]> {
  return async (tenantId, week) => {
    const sa = env("PAYCRAFT_GA4_SA_JSON") ?? ""
    if (!sa) return null
    const { data } = await db.from("tenant_ga4_connections")
      .select("property_id,stream_ids,verified_at").eq("tenant_id", tenantId).maybeSingle()
    if (!data?.verified_at) return null
    const end = new Date(Date.parse(week.until) - 86_400_000).toISOString().slice(0, 10)
    return ga4WeekForTenant(data, week.weekStart, end, sa)
  }
}

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } })

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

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

export async function handleAttemptInsights(req: Request, deps: HandlerDeps): Promise<Response> {
  if (req.method !== "POST" && req.method !== "GET") return json(405, { error: "method_not_allowed" })
  if (!isServiceRole(req)) return json(401, { error: "service_role_required" })

  const q = new URL(req.url).searchParams
  const rawNow = q.get("now")
  const now = rawNow ? new Date(Date.parse(rawNow)) : new Date()
  if (Number.isNaN(now.getTime())) return json(400, { error: "bad_now", detail: "now must be an ISO-8601 instant" })
  const tenantId = q.get("tenant_id")
  if (tenantId !== null && !UUID.test(tenantId)) return json(400, { error: "bad_tenant_id" })
  const scope = q.get("scope")
  if (scope !== null && scope !== "previous" && scope !== "current") {
    return json(400, { error: "bad_scope", detail: "scope must be 'previous' or 'current'" })
  }

  const apiKey = deps.env("ANTHROPIC_API_KEY")?.trim()
  if (!apiKey) {
    console.warn("[attempt-insights] ANTHROPIC_API_KEY is not set — weekly insights skipped, nothing spent")
    return json(503, {
      ok: false,
      error: "anthropic_key_missing",
      detail: "Set the function secret ANTHROPIC_API_KEY from the org vault alias mbs-claude-api-key-1 " +
        "(supabase secrets set). No insight was attempted.",
    })
  }

  try {
    const db = deps.db()
    const result = await runInsights(db, deps.llm(apiKey), {
      now, tenantId, window: scope === "current" ? "current" : "previous",
      channelDeps: deps.channelDeps, ga4: deps.ga4 ?? ga4FromConnections(db, deps.env),
    })
    console.log(`[attempt-insights] ${JSON.stringify(result)}`)
    return json(result.errors.length ? 500 : 200, { ok: result.errors.length === 0, ...result })
  } catch (e) {
    console.error("[attempt-insights] failed:", (e as Error).message)
    return json(500, { ok: false, error: (e as Error).message })
  }
}
