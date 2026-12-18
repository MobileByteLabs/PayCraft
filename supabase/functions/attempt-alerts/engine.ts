// supabase/functions/attempt-alerts/engine.ts
//
// The attempt alert rules (paycraft-attempt-observability D9) over the attempt record and its timeline
// (migration 210), evaluated by the read-only aggregates of migration 211 on an injected clock:
//
//   critical — sent the moment a run sees them (attempt-stitch runs this every 5 minutes, after stitching):
//     paid_not_granted    the provider took the money and no entitlement followed   key: attempt_id
//     webhook_sig_fail    webhooks refused because their signature did not verify   key: provider code
//     webhook_proc_fail   webhooks verified but the handler could not process them  key: error class
//     failure_rate_spike  last hour's failures at a stage >= 3x the trailing 7-day hourly rate AND >= 5
//                                                                                    key: stage
//     release_regression / sign_in_failing / paywall_silent — the live funnel per app version (migration 224;
//                         thresholds and keys in analytics-rules.ts)
//   digest — bundled once per tenant per hour (the hourly cron):
//     abandon_digest / decline_digest  the previous whole UTC hour                  key: hour-YYYY-MM-DDTHH
//
// Every alert goes through _shared/alert-channels.ts#deliverAlert: stored first (24 h dedupe per
// (tenant, kind, key), the tenant's per-kind toggle), then every enabled channel in parallel. Each rule runs
// on its own — one failing rule is reported in `errors` and never stops the others — and every run ends by
// re-sending the deliveries whose retry is due.

import {
  type AlertDraft,
  type Channel,
  CHANNELS,
  type ChannelDeps,
  deliverAlert,
  type DeliveryOutcome,
  dispatchAlert,
  recordAlert,
  retryDueDeliveries,
} from "../_shared/alert-channels.ts"
import { paywallSilentDraft, releaseRegressionDraft, signInFailingDraft } from "./analytics-rules.ts"
import { CAUSE_LABEL, countryName, failureClassText, type FailureReason, failureReason } from "../_shared/failure-reason.ts"
import { knob } from "../_shared/rconfig.ts"

// deno-lint-ignore no-explicit-any
type Any = any

// Thresholds are rconfig knobs (_shared/rconfig.ts DEFAULTS carries the shipped values): the spike floor and
// multiplier, how far back a paid_not_granted is alerted, and the webhook-failure window per critical run.

export type AlertMode = "critical" | "digest" | "retry"

export interface AlertRunResult {
  mode: AlertMode
  at: string
  created: number
  deduped: number
  deliveries_sent: number
  deliveries_failed: number
  retried: number
  errors: string[]
}

function newResult(mode: AlertMode, now: Date): AlertRunResult {
  return { mode, at: now.toISOString(), created: 0, deduped: 0, deliveries_sent: 0, deliveries_failed: 0, retried: 0, errors: [] }
}

function count(result: AlertRunResult, deliveries: DeliveryOutcome[]) {
  for (const d of deliveries) d.ok ? result.deliveries_sent++ : result.deliveries_failed++
}

async function rpcRows(db: Any, fn: string, args: Record<string, unknown>): Promise<Any[]> {
  const { data, error } = await db.rpc(fn, args)
  if (error) throw new Error(`${fn}: ${error.message}`)
  return (data ?? []) as Any[]
}

async function raise(db: Any, result: AlertRunResult, draft: AlertDraft, deps: ChannelDeps) {
  try {
    const r = await deliverAlert(db, draft, deps)
    if (!r.alertId) {
      result.deduped++
      return
    }
    result.created++
    count(result, r.deliveries)
  } catch (e) {
    result.errors.push(`${draft.kind}/${draft.dedupeKey}: ${(e as Error).message}`)
  }
}

async function rule(result: AlertRunResult, name: string, fn: () => Promise<void>) {
  try {
    await fn()
  } catch (e) {
    result.errors.push(`${name}: ${(e as Error).message}`)
  }
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`
const hhmm = (iso: string) => new Date(iso).toISOString().slice(11, 16)
const testMode = (mode: string | null | undefined) => (mode === "test" ? " (test mode)" : "")
/** "stripe_signature" → "stripe"; "razorpay_webhook" → "razorpay". */
export const providerOf = (code: string) => code.replace(/_(signature|webhook)$/, "")

function breakdown(label: string, m: Record<string, number> | null | undefined): string | null {
  const entries = Object.entries(m ?? {}).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
  return entries.length ? `${label}: ${entries.map(([k, v]) => `${k} ${v}`).join(", ")}` : null
}

// ── Drafts (pure: one row in, one alert out) ────────────────────────────────────────────────────────────

export function paidNotGrantedDraft(r: Any, now: Date): AlertDraft {
  const what = r.plan ? `${r.plan} via ${r.provider}` : `a ${r.provider} purchase`
  return {
    tenantId: r.tenant_id,
    kind: "paid_not_granted",
    severity: "critical",
    dedupeKey: r.attempt_id,
    title: `Paid but not granted — ${what}${testMode(r.mode)}`,
    body: [
      `The provider reported a payment for attempt ${r.attempt_id}${r.paid_at ? ` at ${new Date(r.paid_at).toISOString()}` : ""}, ` +
      `but no entitlement was written. The buyer has paid and has no access — grant it or refund the payment.`,
      r.error_message ? `Detail: ${r.error_message}` : null,
    ].filter(Boolean).join("\n"),
    payload: {
      attempt_id: r.attempt_id, provider: r.provider, mode: r.mode, plan: r.plan, correlation: r.correlation,
      error_code: r.error_code, paid_at: r.paid_at, flagged_at: r.flagged_at,
    },
    stage: "entitlement",
    code: r.error_code ?? null,
    correlation: r.correlation ?? null,
    at: now,
  }
}

export function webhookFailureDraft(r: Any, now: Date): AlertDraft {
  const sig = r.kind === "webhook_sig_fail"
  const provider = providerOf(sig ? r.group_key : r.error_class)
  const n = plural(r.failures, `${provider} webhook`)
  return {
    tenantId: r.tenant_id,
    kind: sig ? "webhook_sig_fail" : "webhook_proc_fail",
    severity: "critical",
    dedupeKey: r.group_key,
    title: sig ? `Webhook signature check failing — ${provider}` : `Webhook processing failing — ${provider}`,
    body: [
      sig
        ? `${n} refused in the last ${knob("alerts_webhook_window_min")} minutes because the signature did not verify. The webhook ` +
          `secret saved in PayCraft does not match the one at ${provider}: buyers are charged but PayCraft cannot grant them.`
        : `${n} could not be processed in the last ${knob("alerts_webhook_window_min")} minutes (${plural(r.attempts, "attempt")} affected). ` +
          `Purchases may be paid without access until this is fixed.`,
      r.error_codes?.length ? `Codes: ${r.error_codes.join(", ")}` : null,
      r.last_message ? `Last error: ${r.last_message}` : null,
    ].filter(Boolean).join("\n"),
    payload: {
      provider, error_class: r.error_class, error_codes: r.error_codes, failures: r.failures, attempts: r.attempts,
      first_at: r.first_at, last_at: r.last_at, sample_attempt_ids: r.sample_attempt_ids,
    },
    stage: "webhook",
    code: (r.error_codes?.[0] as string | undefined) ?? null,
    at: now,
  }
}

/**
 * Order-of-magnitude bucket of a spike, so a spike that gets ~10x worse in the same 24 h re-alerts instead of
 * being silenced by the stage-only dedupe. 5 failures → b0, 50 → b1, 500 → b2. Stateless (no "previous" needed).
 */
export const spikeBucket = (failures: number) => `b${Math.floor(Math.log10(Math.max(1, failures)))}`

export function spikeDraft(r: Any, now: Date): AlertDraft {
  const rate = Number(r.baseline_rate_per_hour)
  return {
    tenantId: r.tenant_id,
    kind: "failure_rate_spike",
    severity: "critical",
    // stage + magnitude bucket: the first spike alerts, and a 10x-worse one re-alerts within the 24 h window.
    dedupeKey: `${r.stage}:${spikeBucket(Number(r.failures))}`,
    title: `Failure spike at the ${r.stage} stage — ${plural(r.failures, "failure")} in the last hour`,
    body: [
      `${plural(r.failures, "purchase-attempt failure")} at the ${r.stage} stage between ${hhmm(r.window_start)} and ` +
      `${hhmm(r.window_end)} UTC, against a 7-day average of ${rate.toFixed(2)} an hour.`,
      r.top_error_classes?.length
        ? `Most recent: ${r.top_error_classes.map((c: string) => `${failureClassText(c)} [${c}]`).join("; ")}`
        : null,
    ].filter(Boolean).join("\n"),
    payload: {
      stage: r.stage, failures: r.failures, baseline_failures: r.baseline_failures, baseline_rate_per_hour: rate,
      window_start: r.window_start, window_end: r.window_end, top_error_classes: r.top_error_classes,
    },
    stage: r.stage,
    at: now,
  }
}

/**
 * A web-lane buyer abandoned a purchase worth at least the high-value floor (246). Immediate, so the owner can
 * follow up personally; the price leads the title (dollar-weighted), the "why" comes from failure-reason, and the
 * body notes the automatic win-back is on its way when recovery is enabled. Dedupe one per attempt per 24 h.
 */
export function highValueAbandonDraft(r: Any, now: Date): AlertDraft {
  const price = `${(Number(r.base_price_cents) / 100).toFixed(2)} ${r.base_currency ?? ""}`.trim()
  const what = r.plan ? `${r.plan} via ${r.provider}` : `a ${r.provider} checkout`
  const why = r.outcome === "payment_failed"
    ? failureReason(r.error_class, r.error_code).text
    : "the buyer left checkout without paying"
  return {
    tenantId: r.tenant_id,
    kind: "high_value_abandon",
    severity: "critical",
    dedupeKey: r.attempt_ref,
    title: `High-value abandon — ${price} · ${what}${testMode(r.mode)}`,
    body: [
      `A buyer abandoned a ${price} purchase (${what}): ${why}.`,
      `Worth a personal follow-up — an AI win-back email goes out automatically when recovery is enabled.`,
    ].join("\n"),
    payload: {
      attempt_ref: r.attempt_ref, plan: r.plan, provider: r.provider, outcome: r.outcome,
      base_price_cents: r.base_price_cents, base_currency: r.base_currency,
    },
    stage: "checkout",
    code: r.error_code ?? null,
    at: now,
  }
}

export function digestDraft(kind: "abandon_digest" | "decline_digest", r: Any, now: Date, daily = false): AlertDraft {
  const reasons = explainReasons(r.reasons, kind === "abandon_digest")
  // "Declined" only when every failure was a refused payment; a store or network error is not a decline.
  const allDeclined = reasons.length > 0 && reasons.every((x) => x.cause === "declined")
  const noun = kind === "abandon_digest"
    ? plural(r.count, "checkout") + " abandoned"
    : plural(r.count, "payment") + (allDeclined ? " declined" : " failed")
  const top = kind === "decline_digest" && reasons[0] ? `: ${reasons[0].text}` : ""
  const day = new Date(r.window_start).toISOString().slice(0, 10)
  return {
    tenantId: r.tenant_id,
    kind,
    severity: "digest",
    // daily: one per UTC day; hourly: one per UTC hour. Daily tenants never also get the hourly row (engine routes).
    dedupeKey: daily ? `day-${day}` : `hour-${new Date(r.window_start).toISOString().slice(0, 13)}`,
    title: daily
      ? `${noun} on ${day} (UTC)${top}`
      : `${noun} between ${hhmm(r.window_start)} and ${hhmm(r.window_end)} UTC${top}`,
    body: [
      reasons.length ? ["Why:", ...reasons.map(reasonLine)].join("\n") : breakdown("Reasons", r.top_codes),
      breakdown("By provider", r.by_provider),
      breakdown("By plan", r.by_plan),
    ].filter(Boolean).join("\n"),
    payload: {
      count: r.count, window_start: r.window_start, window_end: r.window_end,
      by_provider: r.by_provider, by_plan: r.by_plan, top_codes: r.top_codes,
      reasons: reasons.map(({ cause, text, fix, count, countries, error_class, error_code }) =>
        ({ cause, text, fix, count, countries, error_class, error_code })),
    },
    at: now,
  }
}

type ExplainedReason = FailureReason & {
  count: number
  countries: string[]
  error_class: string | null
  error_code: string | null
}

/** The summary's (class, code, count, countries) rows → reasons in words, most frequent first. */
export function explainReasons(rows: Any, abandoned = false): ExplainedReason[] {
  if (!Array.isArray(rows)) return []
  return rows.map((x: Any) => ({
    // An abandon carries no code when the buyer simply never came back.
    ...(abandoned && !x.error_class && !x.error_code
      ? { cause: "buyer" as const, text: "The buyer started checkout and didn't finish" }
      : failureReason(x.error_class, x.error_code)),
    count: Number(x.count) || 0,
    countries: Array.isArray(x.countries) ? x.countries : [],
    error_class: x.error_class ?? null,
    error_code: x.error_code ?? null,
  }))
}

/** "• 1 × Google Play billing isn't available on the buyer's phone while loading the plan — Bhutan [query_3]". */
export function reasonLine(x: ExplainedReason): string {
  const where = x.countries.length ? ` — ${x.countries.map(countryName).join(", ")}` : ""
  const code = x.error_code ?? x.error_class
  return [
    `• ${x.count} × ${x.text} (${CAUSE_LABEL[x.cause]})${where}${code ? ` [${code}]` : ""}`,
    x.fix ? `  ${x.fix}` : null,
  ].filter(Boolean).join("\n")
}

/**
 * The owner's alerts are not getting through: in the window, every external-channel delivery failed and none
 * was delivered. Inbox-visible (tenant_alerts is read directly), dedupe one per tenant per day. Never
 * suppressible — the one alert that says alerting is broken. Source: alert_channel_health (migration 243).
 */
export function channelHealthDraft(r: Any, now: Date): AlertDraft {
  const channels = Array.isArray(r.channels) && r.channels.length ? ` (${r.channels.join(", ")})` : ""
  return {
    tenantId: r.tenant_id,
    kind: "channel_health",
    severity: "critical",
    dedupeKey: `day-${now.toISOString().slice(0, 10)}`,
    title: "Alerts aren't being delivered",
    body: [
      `${plural(Number(r.alerts), "alert")} in the last ${knob("alerts_channel_health_window_min")} minutes could not ` +
      `reach any of your external channels${channels} — every attempt failed. You are reading this in the dashboard ` +
      `inbox because that is the only channel still working.`,
      `Check Settings ▸ Alert channels: a rotated Slack URL, a changed webhook secret or a bouncing owner email are the usual causes.`,
    ].join("\n"),
    payload: {
      alerts: Number(r.alerts), failed_deliveries: Number(r.failed_deliveries), channels: r.channels ?? [],
      window_start: r.first_at, window_end: r.last_at,
    },
    at: now,
  }
}

// ── Runs ────────────────────────────────────────────────────────────────────────────────────────────────

async function retryInto(db: Any, result: AlertRunResult, deps: ChannelDeps) {
  await rule(result, "retry", async () => {
    const retried = await retryDueDeliveries(db, deps)
    result.retried += retried.length
    count(result, retried)
  })
}

/**
 * Per-tenant threshold overrides (migration 244 tenants.alert_overrides). An owner RAISES a floor to cut noise
 * on a high-volume app; the engine drops candidates below the tenant's own floor before alerting. Absent → the
 * global rconfig knob. (Lowering below the global floor is out of scope — the aggregate pre-filters on it.)
 */
async function loadOverrides(db: Any, result: AlertRunResult): Promise<(tid: string, key: string, value: number) => boolean> {
  const overrides = new Map<string, Record<string, number>>()
  try {
    for (const r of await rpcRows(db, "alert_threshold_overrides", {})) {
      overrides.set(r.tenant_id, (r.overrides ?? {}) as Record<string, number>)
    }
  } catch (e) {
    result.errors.push(`alert_threshold_overrides: ${(e as Error).message}`)
  }
  const g = knob as unknown as (k: string) => number
  return (tid, key, value) => value >= (overrides.get(tid)?.[key] ?? g(key))
}

/** The critical rules, then due retries. */
export async function runCritical(db: Any, now: Date, deps: ChannelDeps = {}): Promise<AlertRunResult> {
  const d: ChannelDeps = { ...deps, now: () => now }
  const result = newResult("critical", now)
  const iso = now.toISOString()
  const floorOk = await loadOverrides(db, result)
  await rule(result, "paid_not_granted", async () => {
    for (const r of await rpcRows(db, "attempt_alert_paid_not_granted", { p_now: iso, p_lookback_minutes: knob("alerts_paid_not_granted_lookback_min") })) {
      await raise(db, result, paidNotGrantedDraft(r, now), d)
    }
  })
  await rule(result, "webhook_failures", async () => {
    for (const r of await rpcRows(db, "attempt_alert_webhook_failures", { p_now: iso, p_window_minutes: knob("alerts_webhook_window_min") })) {
      await raise(db, result, webhookFailureDraft(r, now), d)
    }
  })
  await rule(result, "failure_rate_spike", async () => {
    for (
      const r of await rpcRows(db, "attempt_failure_spikes_current_hour", {
        p_now: iso,
        p_min_failures: knob("alerts_spike_min_failures"),
        p_multiplier: knob("alerts_spike_multiplier"),
      })
    ) {
      if (!floorOk(r.tenant_id, "alerts_spike_min_failures", Number(r.failures))) continue
      await raise(db, result, spikeDraft(r, now), d)
    }
  })
  await rule(result, "high_value_abandon", async () => {
    const minCents = Number(knob("alerts_high_value_abandon_min_cents"))
    for (
      const r of await rpcRows(db, "attempt_alert_high_value_abandons", {
        p_now: iso,
        p_window_min: knob("alerts_high_value_abandon_window_min"),
      })
    ) {
      if (Number(r.base_price_cents) >= minCents) await raise(db, result, highValueAbandonDraft(r, now), d)
    }
  })
  // floor: the per-tenant override field that gates this rule (RAISE-only, migration 244).
  const analytics = async (
    name: string,
    fn: string,
    args: Record<string, unknown>,
    draft: (r: Any, now: Date) => AlertDraft | null,
    floor?: { knob: string; field: string },
  ) => {
    await rule(result, name, async () => {
      for (const r of await rpcRows(db, fn, { p_now: iso, ...args })) {
        if (floor && !floorOk(r.tenant_id, floor.knob, Number(r[floor.field]))) continue
        const a = draft(r, now)
        if (a) await raise(db, result, a, d)
      }
    })
  }
  await analytics("release_regression", "analytics_alert_release_regression",
    { p_window_days: knob("alerts_release_window_days"), p_min_devices: knob("alerts_release_min_devices") }, releaseRegressionDraft,
    { knob: "alerts_release_min_devices", field: "paywall_view_devices" })
  await analytics("sign_in_failing", "analytics_alert_sign_in_failing",
    { p_window_minutes: knob("alerts_signin_window_min"), p_min_fails: knob("alerts_signin_min_fails") }, signInFailingDraft,
    { knob: "alerts_signin_min_fails", field: "sign_in_fails" })
  await analytics("paywall_silent", "analytics_alert_paywall_silent",
    { p_window_minutes: knob("alerts_silent_window_min"), p_min_baseline: knob("alerts_silent_min_baseline") }, paywallSilentDraft,
    { knob: "alerts_silent_min_baseline", field: "baseline_mean" })
  await rule(result, "channel_health", async () => {
    for (
      const r of await rpcRows(db, "alert_channel_health", {
        p_now: iso,
        p_window_min: knob("alerts_channel_health_window_min"),
        p_min_alerts: knob("alerts_channel_health_min_alerts"),
      })
    ) {
      await raise(db, result, channelHealthDraft(r, now), d)
    }
  })
  await retryInto(db, result, d)
  return result
}

/**
 * The abandon + decline digests, then due retries. Each tenant is on exactly one cadence (migration 244
 * tenant_alert_prefs.digest_daily): hourly tenants get the previous whole UTC hour every run; daily tenants are
 * skipped hourly and get the previous whole UTC day once, at the configured UTC hour.
 */
export async function runDigest(db: Any, now: Date, deps: ChannelDeps = {}): Promise<AlertRunResult> {
  const d: ChannelDeps = { ...deps, now: () => now }
  const result = newResult("digest", now)
  const iso = now.toISOString()
  const daily = new Set<string>()
  try {
    for (const r of await rpcRows(db, "attempt_daily_digest_tenants", {})) daily.add(r.tenant_id)
  } catch (e) {
    result.errors.push(`attempt_daily_digest_tenants: ${(e as Error).message}`)
  }
  const hourly = (kind: "abandon_digest" | "decline_digest", fn: string) =>
    rule(result, kind, async () => {
      for (const r of await rpcRows(db, fn, { p_now: iso })) {
        if (r.count > 0 && !daily.has(r.tenant_id)) await raise(db, result, digestDraft(kind, r, now), d)
      }
    })
  await hourly("abandon_digest", "attempt_hourly_abandon_summary")
  await hourly("decline_digest", "attempt_hourly_decline_summary")
  // Daily cadence: one run a day, at the configured UTC hour, for the daily-opted tenants only.
  if (now.getUTCHours() === knob("alerts_daily_digest_hour_utc")) {
    const dailyRule = (kind: "abandon_digest" | "decline_digest", fn: string) =>
      rule(result, `${kind}_daily`, async () => {
        for (const r of await rpcRows(db, fn, { p_now: iso })) {
          if (r.count > 0 && daily.has(r.tenant_id)) await raise(db, result, digestDraft(kind, r, now, true), d)
        }
      })
    await dailyRule("abandon_digest", "attempt_daily_abandon_summary")
    await dailyRule("decline_digest", "attempt_daily_decline_summary")
  }
  await retryInto(db, result, d)
  return result
}

/** Only the due retries. */
export async function runRetry(db: Any, now: Date, deps: ChannelDeps = {}): Promise<AlertRunResult> {
  const result = newResult("retry", now)
  await retryInto(db, result, { ...deps, now: () => now })
  return result
}

/**
 * The dashboard's "Send test" (Settings ▸ Alert channels): a channel_test alert to one channel, or every
 * enabled one when [channel] is null. Never deduped (keyed by the instant) and never subject to a kind toggle.
 */
export async function sendChannelTest(
  db: Any,
  tenantId: string,
  channel: Channel | null,
  now: Date,
  deps: ChannelDeps = {},
): Promise<{ alertId: string; deliveries: DeliveryOutcome[] }> {
  const draft: AlertDraft = {
    tenantId,
    kind: "channel_test",
    severity: "digest",
    dedupeKey: `test-${now.toISOString()}`,
    title: "Test alert",
    body: "This is a test of your PayCraft alert channels. Real alerts arrive here when a purchase attempt needs attention.",
    payload: { test: true, channel },
    at: now,
  }
  const id = await recordAlert(db, draft, now)
  if (!id) throw new Error("channel_test not recorded")
  const deliveries = await dispatchAlert(db, {
    id, tenant_id: tenantId, kind: draft.kind, severity: draft.severity, title: draft.title, body: draft.body,
    body_html: null, payload: draft.payload ?? {}, created_at: now.toISOString(),
  }, { ...deps, now: () => now }, channel ? [channel] : CHANNELS)
  return { alertId: id, deliveries }
}
