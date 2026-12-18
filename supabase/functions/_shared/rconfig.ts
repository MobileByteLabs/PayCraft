// supabase/functions/_shared/rconfig.ts
//
// Operational knobs read from rconfig (rconfig.mobilebytesensei.com) as SERVER-ONLY parameters, so an
// operator changes a threshold, a rate limit or a timeout from the dashboard and publishes — no deploy.
//
// Shape:
//   - DEFAULTS is every key the server reads, with the value the code shipped with. It is the whole
//     truth when rconfig is unreachable, unpublished, or the token is missing: `knob()` returns the
//     default, so a cold start during an outage serves exactly what the code served before rconfig.
//   - `ready()` loads (or refreshes) the published snapshot. One API call per isolate cold start, one
//     per REFRESH_MS when a request lands after that — a Supabase edge isolate is short-lived, so the
//     SDK's background timer never fires between invocations and the age check here replaces it.
//     Awaited at the top of the cron-driven handlers (alerts, stitch, store sync) where the fresh value
//     matters; the request-path readers (rate limits) call `knob()` synchronously, which returns the
//     current snapshot or the default and kicks a refresh for the next request when stale.
//   - A failed first load is logged once and leaves defaults in place; a failed refresh keeps the last
//     good snapshot (the SDK does that itself).
//
// Token: RCONFIG_TOKEN, an rcp_ access token with `read` on the PayCraft app (vault alias
// paycraft-rconfig-token, category supabase_edge). Without it every knob is its default. RCONFIG_APP_ID
// overrides the PayCraft app id below; RCONFIG_ENV selects dev | staging | prod (default prod).
//
// Tests inject a snapshot with `__setKnobsForTest`; nothing here reaches the network under test.

import { createServerConfig } from "npm:@mobilebytelabs/rconfig-server@0.1.1"

export const DEFAULTS = {
  // attempt-alerts/engine.ts
  alerts_spike_min_failures: 5,
  alerts_spike_multiplier: 3,
  alerts_paid_not_granted_lookback_min: 24 * 60,
  alerts_webhook_window_min: 60,
  // attempt-alerts/analytics-rules.ts
  alerts_release_min_devices: 30,
  alerts_release_purchase_rate_ratio: 0.5,
  alerts_release_fail_share_multiplier: 2,
  alerts_release_window_days: 7,
  alerts_signin_min_fails: 5,
  alerts_signin_fail_share: 0.3,
  alerts_signin_window_min: 60,
  alerts_silent_min_baseline: 5,
  alerts_silent_window_min: 60,
  alerts_channel_health_window_min: 360,
  alerts_channel_health_min_alerts: 2,
  alerts_daily_digest_hour_utc: 9,
  // Web abandon recovery (246). high-value owner alert fires for a web abandon whose product base price is at
  // or above this many minor units (per-currency, not USD-normalised — the house convention; ~$5 / ₹5 / €5).
  alerts_high_value_abandon_min_cents: 500,
  alerts_high_value_abandon_window_min: 60,
  // The buyer-recovery email loop (Worker-side): how long an abandon stays eligible, the per-buyer cap, the
  // offer life, and the per-message AI budget. Read by the dashboard recovery cron (dashboard/lib/rconfig.ts).
  recover_lookback_min: 1440,
  recover_cap_days: 14,
  recover_offer_hours: 72,
  recover_ai_budget_usd: 0.05,
  // tenant-alerts/index.ts
  tenant_alerts_limit_warn: 0.8,
  tenant_alerts_webhook_fail_threshold: 5,
  tenant_alerts_expiry_warn_days: 7,
  tenant_alerts_dedup_hours: 24,
  // attempt-stitch/stitch.ts
  stitch_paid_cutoff_min: 10,
  stitch_abandon_min: 120,
  stitch_batch: 500,
  // health/index.ts
  health_webhook_fail_window_min: 60,
  // rate limits: burst tokens + refill per second (_shared/rate-limit.ts buckets)
  ratelimit_webhook_burst: 60,
  ratelimit_webhook_refill: 1,
  ratelimit_checkout_initiate_burst: 10,
  ratelimit_checkout_initiate_refill: 0.2,
  ratelimit_winback_burst: 30,
  ratelimit_winback_refill: 0.5,
  ratelimit_config_fetch_burst: 60,
  ratelimit_config_fetch_refill: 1,
  ratelimit_coupon_validate_burst: 60,
  ratelimit_coupon_validate_refill: 1,
  ratelimit_attribution_ids_burst: 30,
  ratelimit_attribution_ids_refill: 0.5,
  ratelimit_events_burst: 60,
  ratelimit_events_refill: 1,
  ratelimit_subscription_cancel_burst: 10,
  ratelimit_subscription_cancel_refill: 0.2,
  ratelimit_subscription_change_burst: 10,
  ratelimit_subscription_change_refill: 0.2,
  events_max_skew_days: 7,
  // outbound timeouts and retries
  alert_channel_timeout_ms: 10_000,
  alert_retry_batch: 200,
  attribution_max_attempts: 5,
  attribution_timeout_ms: 5_000,
  // store-sync/index.ts
  store_sync_default_days: 2,
  store_sync_play_recency_days: 35,
  store_sync_max_tokens: 2000,
  // attempt-insights/engine.ts
  insights_max_tokens: 2048,
  insights_prices_usd_per_mtok: {
    "claude-sonnet-5-5": { input: 2, output: 10, cacheRead: 0.2 },
    "claude-opus-5-5": { input: 4, output: 20, cacheRead: 0.2 },
    "claude-haiku-5-5": { input: 0.1, output: 0.5, cacheRead: 0.01 },
  } as Record<string, { input: number; output: number; cacheRead: number }>,
  // config/index.ts — Stage B pricing cutover (the shadow-read DB check still applies)
  pricing_stage_b_enabled: false,
  // _shared/billing-issues.ts — days a failed renewal may keep retrying before PayCraft cancels the subscription
  // itself; 0 = cancel on the first failure. The user is told either way.
  billing_dunning_window_days: 3,
}

export type KnobKey = keyof typeof DEFAULTS
type Rc = ReturnType<typeof createServerConfig>

/** The PayCraft app in rconfig (registered 2026-12-02, platform web). Not a secret; RCONFIG_APP_ID overrides it. */
export const PAYCRAFT_APP_ID = "129f39cb-00c2-4d31-be19-4b8baaebb907"
const REFRESH_MS = 60_000
let rc: Rc | null = null
let loadedAt = 0
let loading: Promise<void> | null = null
let warned = false
let testSnapshot: Partial<Record<KnobKey, unknown>> | null = null

function client(): Rc | null {
  if (rc) return rc
  const token = Deno.env.get("RCONFIG_TOKEN")
  const appId = Deno.env.get("RCONFIG_APP_ID") ?? PAYCRAFT_APP_ID
  if (!token) return null
  rc = createServerConfig({
    appId,
    token,
    environment: (Deno.env.get("RCONFIG_ENV") as "dev" | "staging" | "prod" | undefined) ?? "prod",
    refreshSeconds: 0, // the isolate dies between invocations; ready() refreshes on age instead
    defaults: DEFAULTS,
  })
  return rc
}

/** Load the snapshot if never loaded, refresh it if older than REFRESH_MS. Never throws. */
export function ready(): Promise<void> {
  if (testSnapshot) return Promise.resolve()
  const c = client()
  if (!c || loading) return loading ?? Promise.resolve()
  if (loadedAt && Date.now() - loadedAt < REFRESH_MS) return Promise.resolve()
  loading = (loadedAt ? c.refresh() : c.init())
    .then(() => { loadedAt = Date.now() })
    .catch((e) => {
      if (!warned) console.warn(`[rconfig] unreachable, serving defaults: ${(e as Error).message}`)
      warned = true
      loadedAt ||= 1 // a failed first load still counts as "tried": retry on the next refresh window
    })
    .finally(() => { loading = null })
  return loading
}

/**
 * The current value of a knob: the published value when a snapshot is loaded, else the default.
 * Synchronous. When the snapshot is stale this kicks a refresh for the next caller.
 */
export function knob<K extends KnobKey>(key: K): (typeof DEFAULTS)[K] {
  if (testSnapshot && key in testSnapshot) return testSnapshot[key] as (typeof DEFAULTS)[K]
  const c = client()
  if (!c || !loadedAt) {
    if (c) void ready()
    return DEFAULTS[key]
  }
  if (Date.now() - loadedAt >= REFRESH_MS) void ready()
  try {
    const v = c.evaluate({ platform: "web", app_version: "0" }).getValue(key)
    return (v.source === "remote" && typeof v.value === typeof DEFAULTS[key] ? v.value : DEFAULTS[key]) as (typeof DEFAULTS)[K]
  } catch {
    return DEFAULTS[key]
  }
}

/** Where the knobs come from right now — for /health. */
export function knobsSource(): { source: "rconfig" | "defaults"; version: number | null; age_s: number | null } {
  const c = client()
  if (!c || !loadedAt || loadedAt === 1) return { source: "defaults", version: null, age_s: null }
  try {
    const v = c.evaluate({ platform: "web", app_version: "0" }).version
    return v === null ? { source: "defaults", version: null, age_s: null } : { source: "rconfig", version: v, age_s: Math.round((Date.now() - loadedAt) / 1000) }
  } catch {
    return { source: "defaults", version: null, age_s: null }
  }
}

/** Tests: pin knob values (null clears). */
export function __setKnobsForTest(values: Partial<Record<KnobKey, unknown>> | null): void {
  testSnapshot = values
}
