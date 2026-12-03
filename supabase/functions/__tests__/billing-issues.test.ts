// Run: deno test -A supabase/functions/__tests__/billing-issues.test.ts
//
// _shared/billing-issues.ts (migration 233): a failed renewal opens ONE issue, tells the subscriber once, alerts
// the owner, and either waits for the dunning window (then the hourly job cancels) or cancels at once when the
// window is 0; a paid retry recovers; the provider ending it closes it with the "ended" email.
import { assert, assertEquals } from "https://deno.land/std@0.224.0/assert/mod.ts"
import {
  type BillingIssue,
  dunningDeadline,
  type IssueStore,
  onPaymentFailed,
  onPaymentRecovered,
  onSubscriptionEnded,
  runDunning,
} from "../_shared/billing-issues.ts"
import type { EmailParams } from "../_shared/email.ts"
import { __setKnobsForTest } from "../_shared/rconfig.ts"

function memStore(): IssueStore & { rows: BillingIssue[] } {
  const rows: BillingIssue[] = []
  return {
    rows,
    findOpen: (p, s) => Promise.resolve(rows.find((r) => r.provider === p && r.provider_subscription_id === s && !r.resolved_at) ?? null),
    insert: (row) => { const r = { ...row, id: `i${rows.length + 1}` } as BillingIssue; rows.push(r); return Promise.resolve(r) },
    update: (id, patch) => { const r = rows.find((x) => x.id === id)!; Object.assign(r, patch); return Promise.resolve() },
    due: (now) => Promise.resolve(rows.filter((r) => !r.resolved_at && new Date(r.resolve_by) <= now)),
    appName: () => Promise.resolve("Reels Downloader"),
  }
}
const T0 = new Date("2026-12-02T14:18:00Z")
const failure = { tenantId: "t1", provider: "stripe", subscriptionId: "sub_1", email: "Buyer@X.test", plan: "pro-monthly", mode: "live" as const, hostedInvoiceUrl: "https://invoice.stripe.com/i/1" }
const mailbox = () => { const sent: EmailParams[] = []; return { sent, sendEmail: (p: EmailParams) => { sent.push(p); return Promise.resolve({ ok: true }) } } }

Deno.test("BI-01 the deadline is the knob in days; 0 = now", () => {
  __setKnobsForTest({ billing_dunning_window_days: 3 })
  try {
    assertEquals(dunningDeadline(T0).toISOString(), "2026-12-05T14:18:00.000Z")
    assertEquals(dunningDeadline(T0, 0).toISOString(), T0.toISOString())
  } finally { __setKnobsForTest(null) }
})

Deno.test("BI-02 first failure: one open issue, one user email with the invoice link, one owner alert, nothing cancelled", async () => {
  __setKnobsForTest({ billing_dunning_window_days: 3 })
  const store = memStore(), mail = mailbox(), alerts: unknown[] = []
  let cancelled = 0
  try {
    const issue = await onPaymentFailed(store, failure, { now: () => T0, sendEmail: mail.sendEmail, alertOwner: (a) => { alerts.push(a); return Promise.resolve() }, cancelAtProvider: () => { cancelled++; return Promise.resolve(true) } })
    assertEquals(store.rows.length, 1)
    assertEquals(issue.email, "buyer@x.test") // lower-cased
    assertEquals(issue.resolve_by, "2026-12-05T14:18:00.000Z")
    assertEquals(issue.user_notified_at, T0.toISOString())
    assertEquals(mail.sent.length, 1)
    assertEquals(mail.sent[0].to, "buyer@x.test")
    assert(mail.sent[0].subject.includes("payment failed"), mail.sent[0].subject)
    assert(mail.sent[0].html.includes("https://invoice.stripe.com/i/1") && mail.sent[0].html.includes("3 days"), "email names the link and the window")
    assertEquals(alerts.length, 1)
    assertEquals(cancelled, 0)
    assertEquals(issue.resolved_at, null)
  } finally { __setKnobsForTest(null) }
})

Deno.test("BI-03 a second failure bumps the same issue and sends no second email", async () => {
  __setKnobsForTest({ billing_dunning_window_days: 3 })
  const store = memStore(), mail = mailbox()
  try {
    await onPaymentFailed(store, failure, { now: () => T0, sendEmail: mail.sendEmail })
    const again = await onPaymentFailed(store, { ...failure, hostedInvoiceUrl: null }, { now: () => new Date(T0.getTime() + 86_400_000), sendEmail: mail.sendEmail })
    assertEquals(store.rows.length, 1)
    assertEquals(again.failure_count, 2)
    assertEquals(again.hosted_invoice_url, "https://invoice.stripe.com/i/1") // a null url never erases the link
    assertEquals(again.resolve_by, "2026-12-05T14:18:00.000Z") // the deadline does not move
    assertEquals(mail.sent.length, 1)
  } finally { __setKnobsForTest(null) }
})

Deno.test("BI-04 window 0: cancelled at the provider at once, both emails, resolved cancelled", async () => {
  __setKnobsForTest({ billing_dunning_window_days: 0 })
  const store = memStore(), mail = mailbox()
  const cancelledIds: string[] = []
  try {
    const issue = await onPaymentFailed(store, failure, { now: () => T0, sendEmail: mail.sendEmail, cancelAtProvider: (i) => { cancelledIds.push(i.provider_subscription_id); return Promise.resolve(true) } })
    assertEquals(cancelledIds, ["sub_1"])
    assertEquals(issue.outcome, "cancelled")
    assertEquals(issue.resolved_at, T0.toISOString())
    assertEquals(mail.sent.map((m) => m.subject.includes("ended")), [false, true])
    assert(mail.sent[0].html.includes("has been ended"), "a window-0 failure email says it is already over")
  } finally { __setKnobsForTest(null) }
})

Deno.test("BI-05 a paid retry recovers the issue; the next cycle can open a new one", async () => {
  __setKnobsForTest({ billing_dunning_window_days: 3 })
  const store = memStore()
  try {
    await onPaymentFailed(store, failure, { now: () => T0 })
    const r = await onPaymentRecovered(store, "stripe", "sub_1", { now: () => T0 })
    assertEquals(r?.outcome, "recovered")
    assertEquals(await onPaymentRecovered(store, "stripe", "sub_1"), null) // nothing open
    await onPaymentFailed(store, failure, { now: () => new Date("2027-01-02T00:00:00Z") })
    assertEquals(store.rows.length, 2)
  } finally { __setKnobsForTest(null) }
})

Deno.test("BI-06 the hourly job cancels only issues past their deadline, closes them and emails once", async () => {
  __setKnobsForTest({ billing_dunning_window_days: 3 })
  const store = memStore(), mail = mailbox()
  try {
    await onPaymentFailed(store, failure, { now: () => T0, sendEmail: mail.sendEmail })
    await onPaymentFailed(store, { ...failure, subscriptionId: "sub_2", email: "late@x.test" }, { now: () => new Date("2026-12-04T00:00:00Z"), sendEmail: mail.sendEmail })
    const cancelledIds: string[] = []
    const r = await runDunning(store, { now: () => new Date("2026-12-05T15:00:00Z"), sendEmail: mail.sendEmail, cancelAtProvider: (i) => { cancelledIds.push(i.provider_subscription_id); return Promise.resolve(true) } })
    assertEquals(r, { due: 1, cancelled: 1, failed: [] })
    assertEquals(cancelledIds, ["sub_1"])
    const done = store.rows.find((x) => x.provider_subscription_id === "sub_1")!
    assertEquals(done.outcome, "cancelled")
    assertEquals(mail.sent.filter((m) => m.subject.includes("ended")).map((m) => m.to), ["buyer@x.test"])
    // run again: nothing due, no second ended email
    await runDunning(store, { now: () => new Date("2026-12-05T16:00:00Z"), sendEmail: mail.sendEmail, cancelAtProvider: () => Promise.resolve(true) })
    assertEquals(mail.sent.filter((m) => m.subject.includes("ended")).length, 1)
  } finally { __setKnobsForTest(null) }
})

Deno.test("BI-07 a provider cancel that fails leaves the issue open for the next hour", async () => {
  __setKnobsForTest({ billing_dunning_window_days: 0 })
  const store = memStore(), mail = mailbox()
  try {
    const issue = await onPaymentFailed(store, failure, { now: () => T0, sendEmail: mail.sendEmail, cancelAtProvider: () => Promise.resolve(false) })
    assertEquals(issue.resolved_at, null)
    const r = await runDunning(store, { now: () => new Date(T0.getTime() + 3_600_000), cancelAtProvider: () => Promise.resolve(false) })
    assertEquals(r, { due: 1, cancelled: 0, failed: ["sub_1"] })
    assertEquals(mail.sent.filter((m) => m.subject.includes("ended")).length, 0)
  } finally { __setKnobsForTest(null) }
})

Deno.test("BI-08 the provider ending the subscription closes the issue with the ended email", async () => {
  __setKnobsForTest({ billing_dunning_window_days: 3 })
  const store = memStore(), mail = mailbox()
  try {
    await onPaymentFailed(store, failure, { now: () => T0, sendEmail: mail.sendEmail })
    const r = await onSubscriptionEnded(store, "stripe", "sub_1", { now: () => new Date("2026-12-03T00:00:00Z"), sendEmail: mail.sendEmail })
    assertEquals(r?.outcome, "provider_ended")
    assertEquals(mail.sent.length, 2)
    assert(mail.sent[1].html.includes("Free plan"))
    assertEquals(await onSubscriptionEnded(store, "stripe", "sub_1"), null)
  } finally { __setKnobsForTest(null) }
})
