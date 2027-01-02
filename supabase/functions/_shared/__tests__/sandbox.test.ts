// The PayCraft sandbox's decisions. Run: deno test supabase/functions/_shared/__tests__/sandbox.test.ts
import { assertEquals } from "https://deno.land/std@0.224.0/assert/mod.ts"
import { addInterval, clockSteps, lifecycleFields, purchaseFields } from "../sandbox.ts"
import { paymentOptions } from "../payment-options.ts"

const now = new Date("2027-01-31T10:00:00Z")
const iso = (d: Date | null | undefined) => d?.toISOString() ?? null
const monthly = { type: "subscription", interval: "month", trial_enabled: false }

Deno.test("a period is the plan's interval", () => {
  assertEquals(iso(addInterval(new Date("2027-01-10T00:00:00Z"), "week")), "2027-01-17T00:00:00.000Z")
  assertEquals(iso(addInterval(new Date("2027-01-10T00:00:00Z"), "month")), "2027-02-10T00:00:00.000Z")
  assertEquals(iso(addInterval(new Date("2027-01-10T00:00:00Z"), "quarter")), "2027-04-10T00:00:00.000Z")
  assertEquals(iso(addInterval(new Date("2027-01-10T00:00:00Z"), "semiannual")), "2027-07-10T00:00:00.000Z")
  assertEquals(iso(addInterval(new Date("2027-01-10T00:00:00Z"), "year")), "2028-01-10T00:00:00.000Z")
  assertEquals(iso(addInterval(new Date("2027-01-10T00:00:00Z"), null)), "2027-02-10T00:00:00.000Z")
  assertEquals(iso(addInterval(new Date("2027-01-31T00:00:00Z"), "month")), "2027-02-28T00:00:00.000Z")
  assertEquals(iso(addInterval(new Date("2028-02-29T00:00:00Z"), "year")), "2029-02-28T00:00:00.000Z")
})

Deno.test("a paid checkout starts the trial the plan has, else the first period", () => {
  const trial = purchaseFields({ type: "subscription", interval: "month", trial_enabled: true, trial_duration_days: 3 }, now)
  assertEquals([trial.status, iso(trial.trialEnd), iso(trial.periodEnd)], ["trialing", "2027-02-03T10:00:00.000Z", "2027-02-03T10:00:00.000Z"])
  const paid = purchaseFields(monthly, now)
  assertEquals([paid.status, paid.trialEnd, paid.cancelAtPeriodEnd], ["active", null, false])
  const once = purchaseFields({ type: "one_time" }, now)
  assertEquals([once.status, once.cancelAtPeriodEnd, once.periodEnd!.getUTCFullYear() > 2100], ["active", true, true])
})

Deno.test("lifecycle events move a subscription the way a provider's would", () => {
  const active = { status: "active", current_period_end: "2027-02-10T00:00:00Z", cancel_at_period_end: false }
  const renewed = lifecycleFields("renew", active, "month", now)
  assertEquals("error" in renewed ? null : [renewed.status, iso(renewed.periodStart), iso(renewed.periodEnd)],
    ["active", "2027-02-10T00:00:00.000Z", "2027-03-10T00:00:00.000Z"])
  // a payment that recovers a long-lapsed subscription starts its period now
  const late = lifecycleFields("renew", { ...active, status: "past_due", current_period_end: "2026-12-01T00:00:00Z" }, "month", now)
  assertEquals("error" in late ? null : iso(late.periodStart), now.toISOString())

  assertEquals(lifecycleFields("trial_end", active, "month", now), { error: "not_in_trial" })
  const trialing = { status: "trialing", current_period_end: "2027-02-03T10:00:00Z", cancel_at_period_end: false }
  const converted = lifecycleFields("trial_end", trialing, "month", now)
  assertEquals("error" in converted ? null : [converted.status, iso(converted.trialEnd)], ["active", now.toISOString()])
  const dropped = lifecycleFields("trial_end", { ...trialing, cancel_at_period_end: true }, "month", now)
  assertEquals("error" in dropped ? null : dropped.status, "canceled") // cancelled during the trial: no charge

  const failed = lifecycleFields("payment_failed", active, "month", now)
  assertEquals("error" in failed ? null : [failed.status, failed.periodEnd], ["past_due", null])
  const cancelled = lifecycleFields("cancel", active, "month", now)
  assertEquals("error" in cancelled ? null : [cancelled.status, cancelled.cancelAtPeriodEnd, cancelled.periodEnd], ["active", true, null])
  const expired = lifecycleFields("expire", active, "month", now)
  assertEquals("error" in expired ? null : [expired.status, iso(expired.periodEnd)], ["canceled", now.toISOString()])
  assertEquals(lifecycleFields("renew", { ...active, status: "canceled" }, "month", now), { error: "subscription_ended" })
})

Deno.test("test mode offers the sandbox last, and first only when there is no provider", () => {
  const stripe = [{ provider: "stripe", server: true, url: null }]
  const withProvider = paymentOptions({ providers: stripe, currency: "USD", country: "US", sandbox: true })
  assertEquals(withProvider.map((o) => [o.id, o.recommended]), [["stripe", true], ["sandbox", false]])
  assertEquals(paymentOptions({ providers: [], currency: "USD", country: "US", sandbox: true }).map((o) => [o.id, o.recommended]), [["sandbox", true]])
  assertEquals(paymentOptions({ providers: stripe, currency: "USD", country: "US" }).map((o) => o.id), ["stripe"])
})

Deno.test("the clock moves dates back and everything that came due happens in order", () => {
  const ev = (r: ReturnType<typeof clockSteps>) => ("error" in r ? r.error : r.map((x) => `${x.event}:${x.status}:${iso(x.periodEnd)?.slice(0, 10)}`))
  const active = { status: "active", current_period_end: "2027-02-10T00:00:00Z", cancel_at_period_end: false }
  // 5 days: nothing due, only the dates move
  assertEquals(ev(clockSteps(active, "month", true, 5, now)), ["shift:active:2027-02-05"])
  // 45 days: the period that ran out on 27 Dec renewed, and so did the one after it
  assertEquals(ev(clockSteps(active, "month", true, 45, now)), ["shift:active:2026-12-27", "renew:active:2027-01-27", "renew:active:2027-02-27"])
  // a trial that ran out converts; one the buyer cancelled ends instead
  const trialing = { status: "trialing", current_period_end: "2027-02-03T10:00:00Z", trial_end: "2027-02-03T10:00:00Z", cancel_at_period_end: false }
  assertEquals(ev(clockSteps(trialing, "month", true, 4, now)), ["shift:trialing:2027-01-30", "trial_end:active:2027-02-28"])
  assertEquals(ev(clockSteps({ ...trialing, cancel_at_period_end: true }, "month", true, 4, now)), ["shift:trialing:2027-01-30", "expire:canceled:2027-01-30"])
  // a failed payment is not fixed by waiting; a one-time pass only lapses by its date
  assertEquals(ev(clockSteps({ ...active, status: "past_due" }, "month", true, 45, now)), ["shift:past_due:2026-12-27"])
  assertEquals(ev(clockSteps(active, null, false, 45, now)), ["shift:active:2026-12-27"])
  assertEquals(ev(clockSteps(active, "month", true, 0, now)), "days must be a whole number from 1 to 3660")
})
