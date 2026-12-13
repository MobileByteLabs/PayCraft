// Release / funnel alerts + the Telegram channel (real-time analytics spec 2026-11-28, migration 224).
// The aggregates themselves are proven against Postgres by supabase/tests/224_release_alerts_telegram_test.sql;
// this suite pins the threshold decisions, the Telegram payload, and that the engine wires the rules and the
// sender delivers to Telegram without a Telegram failure failing anything. No network: fetch is injected.
// Run: deno test -A supabase/functions/__tests__/release-alerts.test.ts
import { assert, assertEquals, assertStringIncludes } from "https://deno.land/std@0.224.0/assert/mod.ts"
import { type ChannelDeps, dispatchAlert, type StoredAlert, telegramRequest, telegramText } from "../_shared/alert-channels.ts"
import { hourKey, paywallSilentDraft, releaseRegressionDraft, signInFailingDraft } from "../attempt-alerts/analytics-rules.ts"
import { channelHealthDraft, runCritical, runDigest, spikeBucket, spikeDraft } from "../attempt-alerts/engine.ts"

const NOW = new Date("2026-11-28T10:07:00.000Z")
const T = "11111111-1111-4111-8111-111111111111"
const TOKEN = "123456789:AAH-telegram_secret_token_abcdefghijk"

const release = (o: Record<string, unknown> = {}) => ({
  tenant_id: T, app_version: "3.1.0", previous_version: "3.0.9",
  paywall_view_devices: 40, purchase_devices: 4, purchase_rate: 0.1,
  sign_in_fails: 2, sign_in_completes: 18, sign_in_fail_share: 0.1,
  prev_paywall_view_devices: 100, prev_purchase_devices: 15, prev_purchase_rate: 0.15,
  prev_sign_in_fails: 2, prev_sign_in_completes: 18, prev_sign_in_fail_share: 0.1,
  ...o,
})

// ── release_regression ────────────────────────────────────────────────────────────────────────────────
Deno.test("release_regression: purchase rate below half the previous fires, keyed by app_version", () => {
  const d = releaseRegressionDraft(release({ purchase_rate: 0.07 }), NOW)!
  assertEquals(d.kind, "release_regression")
  assertEquals(d.severity, "critical")
  assertEquals(d.dedupeKey, "3.1.0")
  assertStringIncludes(d.title, "purchase rate down")
  assertStringIncludes(d.body, "7.0% (4/40 devices) vs 15.0% (15/100)")
})

Deno.test("release_regression: exactly half (or better) does not fire", () => {
  assertEquals(releaseRegressionDraft(release({ purchase_rate: 0.075 }), NOW), null)
  assertEquals(releaseRegressionDraft(release(), NOW), null)
})

Deno.test("release_regression: sign-in fail share over 2x the previous fires; exactly 2x does not", () => {
  const d = releaseRegressionDraft(release({ sign_in_fails: 5, sign_in_fail_share: 0.21 }), NOW)!
  assertStringIncludes(d.title, "sign-in failures up")
  assertEquals(d.payload!.sign_in_rise, true)
  assertEquals(releaseRegressionDraft(release({ sign_in_fails: 5, sign_in_fail_share: 0.2 }), NOW), null)
})

Deno.test("release_regression: fewer than 5 sign-in failures never fires on share alone (0% previous)", () => {
  const zeroBefore = { prev_sign_in_fails: 0, prev_sign_in_fail_share: 0 }
  assertEquals(releaseRegressionDraft(release({ ...zeroBefore, sign_in_fails: 1, sign_in_fail_share: 0.05 }), NOW), null)
  assert(releaseRegressionDraft(release({ ...zeroBefore, sign_in_fails: 5, sign_in_fail_share: 0.2 }), NOW))
})

Deno.test("release_regression: < 30 paywall-view devices, no previous version, or undefined rates never fire", () => {
  assertEquals(releaseRegressionDraft(release({ paywall_view_devices: 29, purchase_rate: 0 }), NOW), null)
  assertEquals(releaseRegressionDraft(release({ previous_version: null, purchase_rate: 0 }), NOW), null)
  assertEquals(releaseRegressionDraft(release({ purchase_rate: 0, prev_purchase_rate: 0 }), NOW), null)
  assertEquals(releaseRegressionDraft(release({ sign_in_fail_share: 0.9, prev_sign_in_fail_share: null }), NOW), null)
})

Deno.test("release_regression: Postgres numerics arrive as strings and still decide correctly", () => {
  assert(releaseRegressionDraft(release({ purchase_rate: "0.0500", prev_purchase_rate: "0.1500" }), NOW))
})

// ── sign_in_failing ───────────────────────────────────────────────────────────────────────────────────
Deno.test("sign_in_failing: >= 5 failures and > 30% share fires, keyed by the hour", () => {
  const d = signInFailingDraft({ tenant_id: T, sign_in_fails: 5, sign_in_completes: 10, fails_by_provider: { google: 4, apple: 1 } }, NOW)!
  assertEquals(d.kind, "sign_in_failing")
  assertEquals(d.dedupeKey, "hour-2026-11-28T10")
  assertStringIncludes(d.title, "33.3%")
  assertStringIncludes(d.body, "By provider: google 4, apple 1")
})

Deno.test("sign_in_failing: 4 failures, or exactly 30%, does not fire", () => {
  assertEquals(signInFailingDraft({ tenant_id: T, sign_in_fails: 4, sign_in_completes: 0 }, NOW), null)
  assertEquals(signInFailingDraft({ tenant_id: T, sign_in_fails: 6, sign_in_completes: 14 }, NOW), null)
})

// ── paywall_silent ────────────────────────────────────────────────────────────────────────────────────
Deno.test("paywall_silent: 0 views against a mean >= 5 fires; any view or a mean < 5 does not", () => {
  const d = paywallSilentDraft({ tenant_id: T, paywall_views: 0, baseline_mean: "5.00" }, NOW)!
  assertEquals(d.kind, "paywall_silent")
  assertEquals(d.dedupeKey, hourKey(NOW))
  assertStringIncludes(d.body, "average of 5.0")
  assertEquals(paywallSilentDraft({ tenant_id: T, paywall_views: 1, baseline_mean: 50 }, NOW), null)
  assertEquals(paywallSilentDraft({ tenant_id: T, paywall_views: 0, baseline_mean: 4.99 }, NOW), null)
})

// ── Telegram payload ──────────────────────────────────────────────────────────────────────────────────
const alert = (o: Partial<StoredAlert> = {}): StoredAlert => ({
  id: "a1", tenant_id: T, kind: "release_regression", severity: "critical",
  title: "Release 3.1.0 regressed — purchase rate <down>", body: "Purchase rate 7.0% & falling", payload: {},
  created_at: NOW.toISOString(), ...o,
})

Deno.test("telegramRequest: Bot API sendMessage with chat_id, HTML text, no preview", () => {
  const r = telegramRequest(TOKEN, "-1001234567890", alert(), "Reels & Co")
  assertEquals(r.url, `https://api.telegram.org/bot${TOKEN}/sendMessage`)
  const body = JSON.parse(r.body)
  assertEquals(Object.keys(body).sort(), ["chat_id", "disable_web_page_preview", "parse_mode", "text"])
  assertEquals(body.chat_id, "-1001234567890")
  assertEquals(body.parse_mode, "HTML")
  assertEquals(body.disable_web_page_preview, true)
  assertStringIncludes(body.text, "<b>Reels &amp; Co · Release 3.1.0 regressed — purchase rate &lt;down&gt;</b>")
  assertStringIncludes(body.text, "Purchase rate 7.0% &amp; falling")
  assertStringIncludes(body.text, '<a href="https://paycraft.mobilebytesensei.com/live">')
})

Deno.test("telegramText: non-funnel kinds link to the inbox; long bodies stay under Telegram's 4096 cap", () => {
  assertStringIncludes(telegramText(alert({ kind: "paid_not_granted" })), "/alerts\">")
  assert(telegramText(alert({ body: "x".repeat(4000) })).length < 4096)
})

// ── Delivery + engine wiring ──────────────────────────────────────────────────────────────────────────
type Row = Record<string, unknown>

/** Just enough of the 211/224 RPC surface: targets with Telegram, a recording ledger, canned rule rows. */
function fakeDb(ruleRows: Record<string, Row[]> = {}) {
  const calls: Array<{ fn: string; args: Row }> = []
  const ledger: Row[] = []
  const recorded: Row[] = []
  return {
    calls, ledger, recorded,
    rpc(fn: string, args: Row) {
      calls.push({ fn, args })
      if (fn === "tenant_alert_channels_decrypt") {
        return Promise.resolve({ data: [{ owner_email: null, app_name: "Reels", email_enabled: false, inbox_enabled: true,
          slack_url: null, webhook_url: null, webhook_secret: null, telegram_bot_token: TOKEN, telegram_chat_id: "-42" }], error: null })
      }
      if (fn === "tenant_alert_record") {
        recorded.push(args)
        return Promise.resolve({ data: crypto.randomUUID(), error: null })
      }
      if (fn === "alert_delivery_record") {
        ledger.push(args)
        return Promise.resolve({ data: [{ status: args.p_ok ? "sent" : "failed", attempts: 1, next_retry_at: null }], error: null })
      }
      if (fn === "alert_deliveries_due") return Promise.resolve({ data: [], error: null })
      return Promise.resolve({ data: ruleRows[fn] ?? [], error: null })
    },
  }
}

const fetchThat = (status: number | "throw", seen: string[] = []): ChannelDeps => ({
  now: () => NOW,
  fetch: ((input: RequestInfo | URL) => {
    seen.push(String(input))
    if (status === "throw") return Promise.reject(new TypeError(`error sending request for url (${String(input)})`))
    return Promise.resolve(new Response(status < 400 ? '{"ok":true}' : '{"ok":false,"description":"Unauthorized"}', { status }))
  }) as typeof fetch,
})

Deno.test("dispatchAlert: a configured Telegram gets the message and a 'telegram' ledger row", async () => {
  const db = fakeDb()
  const seen: string[] = []
  const out = await dispatchAlert(db, alert(), fetchThat(200, seen))
  assertEquals(seen, [`https://api.telegram.org/bot${TOKEN}/sendMessage`])
  const tg = out.find((d) => d.channel === "telegram")!
  assertEquals(tg.ok, true)
  assertEquals(db.ledger.find((r) => r.p_channel === "telegram")!.p_ok, true)
})

Deno.test("dispatchAlert: a Telegram failure is recorded, never thrown, and never leaks the token", async () => {
  for (const status of [401, "throw"] as const) {
    const db = fakeDb()
    const out = await dispatchAlert(db, alert(), fetchThat(status))
    const tg = out.find((d) => d.channel === "telegram")!
    assertEquals(tg.ok, false)
    assert(!JSON.stringify(out).includes("telegram_secret_token"), `token leaked (${status})`)
    assert(!JSON.stringify(db.ledger).includes("telegram_secret_token"), `token stored (${status})`)
    assertEquals(out.find((d) => d.channel === "inbox")!.ok, true, "other channels unaffected")
  }
})

Deno.test("runCritical: evaluates the three 224 rules with the contract parameters and raises what fires", async () => {
  const db = fakeDb({
    analytics_alert_release_regression: [release({ purchase_rate: 0.01 })],
    analytics_alert_sign_in_failing: [{ tenant_id: T, sign_in_fails: 2, sign_in_completes: 0 }], // below 5 → no alert
    analytics_alert_paywall_silent: [{ tenant_id: T, paywall_views: 0, baseline_mean: 9 }],
  })
  const r = await runCritical(db, NOW, fetchThat(500))
  assertEquals(r.errors, [])
  assertEquals(db.recorded.map((a) => a.p_kind).sort(), ["paywall_silent", "release_regression"])
  const args = (fn: string) => db.calls.find((c) => c.fn === fn)!.args
  assertEquals(args("analytics_alert_release_regression").p_min_devices, 30)
  assertEquals(args("analytics_alert_sign_in_failing").p_min_fails, 5)
  assertEquals(args("analytics_alert_sign_in_failing").p_window_minutes, 60)
  assertEquals(args("analytics_alert_paywall_silent").p_min_baseline, 5)
  assertEquals(r.created, 2)
  assert(r.deliveries_failed >= 2, "telegram 500s counted as failed deliveries, run still ok")
})

// ── failure_rate_spike escalation (dedupe by stage + magnitude) ───────────────────────────────────────
Deno.test("spikeBucket: order-of-magnitude buckets, so a 10x-worse spike re-alerts", () => {
  assertEquals(spikeBucket(5), "b0")
  assertEquals(spikeBucket(49), "b1")
  assertEquals(spikeBucket(500), "b2")
  // same stage, same magnitude → same dedupe key (silenced); 10x worse → a new key (re-alerts).
  const spike = (failures: number) =>
    spikeDraft({ tenant_id: T, stage: "checkout", failures, baseline_rate_per_hour: 1, window_start: NOW.toISOString(), window_end: NOW.toISOString() }, NOW).dedupeKey
  assertEquals(spike(6), spike(8))
  assert(spike(6) !== spike(80), "a 10x-worse spike must get a fresh dedupe key")
  assertEquals(spike(80), "checkout:b1")
})

// ── channel_health (migration 243) ────────────────────────────────────────────────────────────────────
Deno.test("channelHealthDraft: one per tenant per day, names the failing channels, inbox-visible copy", () => {
  const d = channelHealthDraft(
    { tenant_id: T, alerts: 3, failed_deliveries: 7, channels: ["email", "slack"], first_at: "2026-11-28T05:00:00Z", last_at: NOW.toISOString() },
    NOW,
  )
  assertEquals(d.kind, "channel_health")
  assertEquals(d.severity, "critical")
  assertEquals(d.dedupeKey, "day-2026-11-28")
  assertStringIncludes(d.title, "aren't being delivered")
  assertStringIncludes(d.body, "(email, slack)")
  assertStringIncludes(d.body, "only channel still working")
  assertEquals(d.payload!.failed_deliveries, 7)
})

Deno.test("runCritical: raises channel_health when alert_channel_health returns a tenant, with the contract params", async () => {
  const db = fakeDb({
    alert_channel_health: [{ tenant_id: T, alerts: 2, failed_deliveries: 4, channels: ["slack"], first_at: NOW.toISOString(), last_at: NOW.toISOString() }],
  })
  const r = await runCritical(db, NOW, fetchThat(200))
  assertEquals(r.errors, [])
  assert(db.recorded.some((a) => a.p_kind === "channel_health"), "channel_health recorded (inbox-visible)")
  const args = db.calls.find((c) => c.fn === "alert_channel_health")!.args
  assertEquals(args.p_window_min, 360)
  assertEquals(args.p_min_alerts, 2)
})

// ── #5 per-tenant threshold overrides (migration 244) ─────────────────────────────────────────────────
const spikeRow = (failures: number) => ({
  tenant_id: T, stage: "checkout", failures, baseline_rate_per_hour: 1,
  window_start: NOW.toISOString(), window_end: NOW.toISOString(), top_error_classes: [],
})

Deno.test("runCritical: a per-tenant override RAISES the floor and suppresses a quieter spike", async () => {
  const db = fakeDb({
    attempt_failure_spikes_current_hour: [spikeRow(20)],
    alert_threshold_overrides: [{ tenant_id: T, overrides: { alerts_spike_min_failures: 50 } }],
  })
  const r = await runCritical(db, NOW, fetchThat(200))
  assertEquals(r.errors, [])
  assert(!db.recorded.some((a) => a.p_kind === "failure_rate_spike"), "20 failures < the tenant's floor of 50 → suppressed")
})

Deno.test("runCritical: the same spike alerts at the default floor when there is no override", async () => {
  const db = fakeDb({ attempt_failure_spikes_current_hour: [spikeRow(20)] })
  const r = await runCritical(db, NOW, fetchThat(200))
  assertEquals(r.errors, [])
  assert(db.recorded.some((a) => a.p_kind === "failure_rate_spike"), "20 ≥ the default floor of 5 → alerts")
})

// ── #7 daily-digest cadence (migration 244) ───────────────────────────────────────────────────────────
const digestRow = (count: number, start: string, end: string) =>
  ({ tenant_id: T, count, window_start: start, window_end: end, reasons: [], top_codes: {}, by_provider: {}, by_plan: {} })

Deno.test("runDigest: a daily-cadence tenant is skipped at the hourly run", async () => {
  const db = fakeDb({
    attempt_daily_digest_tenants: [{ tenant_id: T }],
    attempt_hourly_abandon_summary: [digestRow(3, NOW.toISOString(), NOW.toISOString())],
  })
  const r = await runDigest(db, NOW, fetchThat(200)) // NOW = 10:07 UTC, not the daily hour
  assertEquals(r.errors, [])
  assert(!db.recorded.some((a) => a.p_kind === "abandon_digest"), "daily tenant must not get the hourly digest")
})

Deno.test("runDigest: at the daily hour a daily tenant gets a day digest keyed day-… titled 'on <date>'", async () => {
  const nine = new Date("2026-11-28T09:30:00.000Z")
  const db = fakeDb({
    attempt_daily_digest_tenants: [{ tenant_id: T }],
    attempt_daily_abandon_summary: [digestRow(12, "2026-11-27T00:00:00.000Z", "2026-11-28T00:00:00.000Z")],
  })
  const r = await runDigest(db, nine, fetchThat(200))
  assertEquals(r.errors, [])
  const rec = db.recorded.find((a) => a.p_kind === "abandon_digest")
  assert(rec, "daily tenant gets a daily abandon digest at 09:xx UTC")
  assertEquals(rec!.p_dedupe_key, "day-2026-11-27")
  assertStringIncludes(String(rec!.p_title), "on 2026-11-27 (UTC)")
})

Deno.test("runDigest: an hourly-cadence tenant still gets the hourly digest", async () => {
  const db = fakeDb({ attempt_hourly_decline_summary: [digestRow(4, NOW.toISOString(), NOW.toISOString())] })
  const r = await runDigest(db, NOW, fetchThat(200))
  assertEquals(r.errors, [])
  assert(db.recorded.some((a) => a.p_kind === "decline_digest"), "no daily opt-in → hourly digest as before")
})
