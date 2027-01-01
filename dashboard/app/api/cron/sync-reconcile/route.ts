import { NextRequest, NextResponse } from "next/server"
import { createClient as createServiceClient } from "@supabase/supabase-js"
import { reconcile } from "@/lib/sync-reconcile"
import { newRunId } from "@/lib/request-log"

export const dynamic = "force-dynamic"

/**
 * POST /api/cron/sync-reconcile — the background product→provider reconciler (paycraft-provider-product-sync
 * slice 1). Scheduled (Cloudflare Cron Trigger, or pg_cron → this URL), authed by RECOVERY/SYNC cron secret.
 * Re-syncs every product whose rollup `sync_status` is not `synced` to its connected provider lanes via the
 * same idempotent `runProductSync` the manual drain uses — so an unsynced product (reels' dead Play lane) gets
 * repaired on its own instead of waiting for a human to remember. Bounded (`maxProducts`) + cooldown-gated.
 *
 * Service-role DB (no session): a cron has no human and no per-tenant API key, so it uses the service client
 * exactly as the API-key sync path does. The confirm-count gate is NOT applicable here — that gate protects a
 * HUMAN draining a stale drift set; this reconciler re-syncs the literal unsynced rollup idempotently, so there
 * is no stale intent to guard. The deeper, judgement classes (undecided prices, unpublished paywalls, missing
 * credentials) stay with the human-confirmed drain (/api/v1/sync) and are untouched here.
 *
 * 200 { ok, run_id, ...counts } · 401 bad secret · 500.
 */
export async function POST(req: NextRequest) {
  const secret = process.env.SYNC_RECONCILE_SECRET
  const auth = (req.headers.get("authorization") ?? "").replace(/^Bearer\s+/i, "")
  if (!secret || auth !== secret) return NextResponse.json({ error: "unauthorized" }, { status: 401 })

  const url = process.env.NEXT_PUBLIC_SUPABASE_URL
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY
  if (!url || !key) return NextResponse.json({ error: "server not configured" }, { status: 500 })

  const db = createServiceClient(url, key, { auth: { persistSession: false, autoRefreshToken: false } })
  const runId = newRunId()
  const maxProducts = Number(process.env.SYNC_RECONCILE_MAX_PRODUCTS) || 50
  const cooldownMin = Number(process.env.SYNC_RECONCILE_COOLDOWN_MIN) || 30
  try {
    // deno/next type of the service client differs from the ssr client the lib's type references; the shape
    // used (from/select/in/or/order/limit/rpc) is identical, so the cast is safe.
    const result = await reconcile(db as never, { runId, maxProducts, cooldownMin })
    console.log(`[sync-reconcile] run=${runId} ${JSON.stringify(result)}`)
    return NextResponse.json({ ok: true, run_id: runId, ...result })
  } catch (e) {
    console.error("[sync-reconcile] failed:", e instanceof Error ? e.message : String(e))
    return NextResponse.json({ error: e instanceof Error ? e.message : "reconcile failed" }, { status: 500 })
  }
}
