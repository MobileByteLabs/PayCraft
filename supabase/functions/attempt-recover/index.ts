// supabase/functions/attempt-recover/index.ts
//
// Web abandon recovery entry (paycraft-web-abandon-recovery, T6). The loop logic is in run.ts (unit-tested) and
// the real deps in deps.ts (shared with attempt-stitch, which runs the loop on its own 5-minute tick). This file
// only exposes the standalone HTTP entry for tests/ops:
//   POST /functions/v1/attempt-recover[?now=ISO]  (service role) → 200 { ok, ...counts } · 401 · 400 bad now · 500

import { createClient } from "https://esm.sh/@supabase/supabase-js@2.106.1"
import { ready as knobsReady } from "../_shared/rconfig.ts"
import { runRecover } from "./run.ts"
import { buildRecoverDeps } from "./deps.ts"

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } })

function isServiceRole(req: Request): boolean {
  const jwt = (req.headers.get("Authorization") ?? "").replace(/^Bearer\s+/i, "")
  try {
    return JSON.parse(atob(jwt.split(".")[1].replace(/-/g, "+").replace(/_/g, "/")))?.role === "service_role"
  } catch {
    return false
  }
}

export async function handleAttemptRecover(req: Request): Promise<Response> {
  if (req.method !== "POST" && req.method !== "GET") return json(405, { error: "method_not_allowed" })
  if (!isServiceRole(req)) return json(401, { error: "service_role_required" })
  const raw = new URL(req.url).searchParams.get("now")
  const now = raw ? new Date(Date.parse(raw)) : new Date()
  if (Number.isNaN(now.getTime())) return json(400, { error: "bad_now" })
  const db = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, {
    auth: { persistSession: false, autoRefreshToken: false },
  })
  try {
    await knobsReady()
    const result = await runRecover(buildRecoverDeps(db, now))
    console.log(`[attempt-recover] at=${now.toISOString()} ${JSON.stringify(result)}`)
    return json(200, { ok: true, at: now.toISOString(), ...result })
  } catch (e) {
    console.error("[attempt-recover] failed:", (e as Error).message)
    return json(500, { error: (e as Error).message })
  }
}

if (!Deno.env.get("CONFIG_SKIP_SERVE")) {
  Deno.serve(handleAttemptRecover)
}
