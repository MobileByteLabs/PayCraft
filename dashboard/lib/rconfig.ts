// dashboard/lib/rconfig.ts
//
// Operational knobs for the dashboard Worker, read from rconfig as SERVER-ONLY parameters of the PayCraft app
// (the edge functions read theirs through supabase/functions/_shared/rconfig.ts — same app, same snapshot, a
// different set of keys). DEFAULTS is every key this Worker reads, with the value the code shipped with, and is
// what `knob()` answers when rconfig is unreachable, unpublished or the token is missing.
//
// `ready()` loads the published snapshot once per isolate and refreshes it when a call lands after REFRESH_MS;
// a Worker's timers do not run between requests, so this age check replaces the SDK's background timer.
// `knob()` is synchronous: the current snapshot, else the default — and it kicks a refresh when stale. The SDK
// is imported lazily inside ready() so this module costs nothing to import where rconfig is not configured
// (middleware, tests).
//
// Env: RCONFIG_TOKEN (rcp_ read token, vault alias paycraft-rconfig-token; without it every knob is its default),
// RCONFIG_APP_ID (overrides the id below), RCONFIG_ENV (dev | staging | prod; default prod — wrangler.jsonc vars).

export const DEFAULTS = {
  // lib/ai/agent.ts + app/api/ai/ask/route.ts
  ai_chat_max_steps: 8,
  ai_chat_max_step_cost_usd: 0.3,
  ai_chat_step_deadline_ms: 60_000,
  ai_chat_max_output_tokens: 4000,
  ai_chat_tool_calls_per_step: 6,
  ai_chat_tool_result_chars: 8_000,
  ai_chat_history_messages: 20,
  ai_chat_history_message_chars: 6000,
  ai_chat_max_message_chars: 8000,
  ai_chat_key_ttl_min: 10,
  // middleware per-IP limiter (lib/edge-rate-limit.ts) and failed-auth throttle (lib/api-security.ts)
  dash_ratelimit_window_ms: 60_000,
  dash_ratelimit_max_requests: 60,
  auth_fail_window_ms: 60_000,
  auth_fail_max: 20,
  // sync drift (lib/drift-detectors.ts, app/api/sync/drift/route.ts)
  drift_stuck_after_ms: 10 * 60 * 1000,
  drift_cache_ttl_ms: 90_000,
  // store liveness and backend health probes
  store_liveness_cache_ttl_ms: 60_000,
  store_liveness_timeout_ms: 8_000,
  backend_health_timeout_ms: 25_000,
  // App Store Connect product sync (lib/appstore-product-sync.ts)
  asc_concurrency: 10,
  asc_max_price_creates_per_run: 200,
  // lib/experiments.ts
  experiments_min_viewers: 100,
}

export type KnobKey = keyof typeof DEFAULTS

type Rc = {
  init(): Promise<void>
  refresh(): Promise<void>
  evaluate(a: { platform: string; app_version: string }): { version: number | null; getValue(key: string): { value: unknown; source: string } }
}

/** The PayCraft app in rconfig (registered 2026-12-02). Not a secret; RCONFIG_APP_ID overrides it. */
export const PAYCRAFT_APP_ID = "129f39cb-00c2-4d31-be19-4b8baaebb907"
const REFRESH_MS = 60_000
let rc: Rc | null = null
let loadedAt = 0
let loading: Promise<void> | null = null
let warned = false
let testSnapshot: Partial<Record<KnobKey, unknown>> | null = null

const configured = () => !!process.env.RCONFIG_TOKEN

/** Load the snapshot if never loaded, refresh it if older than REFRESH_MS. Never throws. */
export function ready(): Promise<void> {
  if (testSnapshot || !configured()) return Promise.resolve()
  if (loading) return loading
  if (loadedAt && Date.now() - loadedAt < REFRESH_MS) return Promise.resolve()
  loading = (async () => {
    if (!rc) {
      const { createServerConfig } = await import("@mobilebytelabs/rconfig-server")
      rc = createServerConfig({
        appId: process.env.RCONFIG_APP_ID ?? PAYCRAFT_APP_ID,
        token: process.env.RCONFIG_TOKEN,
        environment: (process.env.RCONFIG_ENV as "dev" | "staging" | "prod" | undefined) ?? "prod",
        refreshSeconds: 0, // a Worker's timers do not run between requests; ready() refreshes on age instead
        defaults: DEFAULTS,
      }) as unknown as Rc
    }
    await (loadedAt ? rc.refresh() : rc.init())
    loadedAt = Date.now()
  })()
    .catch((e) => {
      if (!warned) console.warn(`[rconfig] unreachable, serving defaults: ${(e as Error).message}`)
      warned = true
      loadedAt ||= 1 // tried once; the next refresh window retries
    })
    .finally(() => { loading = null })
  return loading
}

/** The published value when a snapshot is loaded, else the default. Synchronous; kicks a refresh when stale. */
export function knob<K extends KnobKey>(key: K): (typeof DEFAULTS)[K] {
  if (testSnapshot && key in testSnapshot) return testSnapshot[key] as (typeof DEFAULTS)[K]
  if (!configured()) return DEFAULTS[key]
  if (!loadedAt || loadedAt === 1 || Date.now() - loadedAt >= REFRESH_MS) void ready()
  if (!rc || !loadedAt || loadedAt === 1) return DEFAULTS[key]
  try {
    const v = rc.evaluate({ platform: "web", app_version: "0" }).getValue(key)
    return (v.source === "remote" && typeof v.value === typeof DEFAULTS[key] ? v.value : DEFAULTS[key]) as (typeof DEFAULTS)[K]
  } catch {
    return DEFAULTS[key]
  }
}

/** Where the knobs come from right now — for the health page. */
export function knobsSource(): { source: "rconfig" | "defaults"; version: number | null; age_s: number | null } {
  if (!rc || !loadedAt || loadedAt === 1) return { source: "defaults", version: null, age_s: null }
  try {
    const v = rc.evaluate({ platform: "web", app_version: "0" }).version
    return v === null ? { source: "defaults", version: null, age_s: null } : { source: "rconfig", version: v, age_s: Math.round((Date.now() - loadedAt) / 1000) }
  } catch {
    return { source: "defaults", version: null, age_s: null }
  }
}

/** Tests: pin knob values (null clears). */
export function __setKnobsForTest(values: Partial<Record<KnobKey, unknown>> | null): void {
  testSnapshot = values
}
