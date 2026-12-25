// T2 + T6: web abandon recovery — pure helpers (recover.ts) + orchestration (run.ts), with fakes.
import { assert, assertEquals, assertStringIncludes } from "https://deno.land/std@0.224.0/assert/mod.ts"
import { copyFromModel, type DueRow, fallbackCopy, priceText, recoverable, recoveryFacts } from "../attempt-recover/recover.ts"
import { type RecoveryConfig, runRecover, type RunRecoverDeps } from "../attempt-recover/run.ts"

const dueRow = (o: Partial<DueRow> = {}): DueRow => ({
  attempt_ref: "att-1",
  tenant_id: "t-1",
  mode: "live",
  email: "buyer@example.com",
  plan: "pro-monthly",
  provider: "stripe",
  outcome: "abandoned",
  error_class: null,
  error_code: null,
  occurred_at: "2026-12-16T08:00:00Z",
  product_name: "Pro",
  amount_cents: 999,
  currency: "USD",
  plan_interval: "month",
  trial_days: null,
  ...o,
})

// ── pure helpers ──────────────────────────────────────────────────────────────────────────────
Deno.test("recoverable: abandon always, unclassified decline yes, server-fault no", () => {
  assert(recoverable(dueRow({ outcome: "abandoned" })))
  assert(recoverable(dueRow({ outcome: "payment_failed", error_class: null, error_code: null })))
  // reconcile_failed is PayCraft/server's fault — not the buyer's to fix, so no nudge
  assert(!recoverable(dueRow({ outcome: "payment_failed", error_class: "reconcile_failed", error_code: "stripe" })))
})

Deno.test("priceText: formats in currency, empty when unknown", () => {
  assertEquals(priceText(999, "USD"), "$9.99")
  assertEquals(priceText(null, "USD"), "")
  assertEquals(priceText(999, null), "")
})

Deno.test("recoveryFacts: carries no email; reason + furthest reflect the outcome", () => {
  const f = recoveryFacts(dueRow(), 50)
  assertEquals(JSON.stringify(f).includes("buyer@example.com"), false)
  assertEquals(f.furthest, "left before paying")
  assertEquals(f.hasOffer, true)
  assertEquals(f.percentOff, 50)
})

Deno.test("fallbackCopy: names the plan and the offer; no fabricated urgency", () => {
  const c = fallbackCopy("ReelApp", recoveryFacts(dueRow(), 30))
  assertEquals(c.source, "fallback")
  assertStringIncludes(c.subject, "Pro")
  assertStringIncludes(c.body, "30% off")
})

Deno.test("copyFromModel: valid → model; missing/oversized → fallback", () => {
  const fb = fallbackCopy("App", recoveryFacts(dueRow(), null))
  assertEquals(copyFromModel({ subject: "s", body: "b", cta_label: "go" }, fb).source, "model")
  assertEquals(copyFromModel({ subject: "s", body: "b" }, fb).source, "fallback") // missing cta
  assertEquals(copyFromModel({ subject: "x".repeat(200), body: "b", cta_label: "go" }, fb).source, "fallback")
})

// ── orchestration ─────────────────────────────────────────────────────────────────────────────
type RecordArg = Parameters<RunRecoverDeps["record"]>[0]

function harness(rows: DueRow[], over: Partial<RunRecoverDeps> = {}) {
  const records: RecordArg[] = []
  const sends: { to: string; subject: string; from?: string }[] = []
  const cfg: RecoveryConfig = { tenant_id: "t-1", coupon_id: "c-1", checkout_url: "https://site.test/checkout", from_name: null, from_email: null, sender_verified: false }
  const deps: RunRecoverDeps = {
    due: () => Promise.resolve(rows),
    config: () => Promise.resolve(cfg),
    couponPercent: () => Promise.resolve(40),
    mintOffer: () => Promise.resolve("offer-1"),
    aiCopy: () => Promise.resolve({ subject: "Still interested?", body: "Finish up.", cta_label: "Upgrade" }),
    sendEmail: (p) => {
      sends.push({ to: p.to, subject: p.subject, from: p.from })
      return Promise.resolve({ ok: true })
    },
    record: (r) => {
      records.push(r)
      return Promise.resolve()
    },
    appName: () => Promise.resolve("ReelApp"),
    optoutBase: "https://edge.test/functions/v1/recovery-optout",
    offerHours: 72,
    aiBudgetUsd: 0.05,
    now: new Date("2026-12-16T10:00:00Z"),
    ...over,
  }
  return { deps, records, sends }
}

Deno.test("runRecover: eligible row → offer + AI copy + email + recorded messaged", async () => {
  const { deps, records, sends } = harness([dueRow()])
  const r = await runRecover(deps)
  assertEquals(r.messaged, 1)
  assertEquals(sends.length, 1)
  assertEquals(records[0].aiSource, "model")
  assertStringIncludes(records[0].ctaUrl!, "pc_offer=offer-1")
  assertStringIncludes(records[0].ctaUrl!, "plan=pro-monthly")
})

Deno.test("runRecover: AI unavailable → fallback copy, still sent", async () => {
  const { deps, records } = harness([dueRow()], { aiCopy: () => Promise.resolve(null) })
  const r = await runRecover(deps)
  assertEquals(r.messaged, 1)
  assertEquals(records[0].aiSource, "fallback")
})

Deno.test("runRecover: email fails → recorded suppressed(email_failed), counted skipped", async () => {
  const { deps, records } = harness([dueRow()], { sendEmail: () => Promise.resolve({ ok: false, error: "bounce" }) })
  const r = await runRecover(deps)
  assertEquals(r.messaged, 0)
  assertEquals(r.skipped, 1)
  assertEquals(records[0].aiSource, null)
  assertStringIncludes(records[0].skipReason!, "email_failed")
})

Deno.test("runRecover: no coupon configured → skipped, nothing sent", async () => {
  const { deps, sends } = harness([dueRow()], {
    config: () => Promise.resolve({ tenant_id: "t-1", coupon_id: null, checkout_url: "https://x", from_name: null, from_email: null, sender_verified: false }),
  })
  const r = await runRecover(deps)
  assertEquals(r.skipped, 1)
  assertEquals(sends.length, 0)
})

Deno.test("runRecover: a server-fault failure is not recoverable → skipped", async () => {
  const { deps, sends } = harness([dueRow({ outcome: "payment_failed", error_class: "reconcile_failed", error_code: "stripe" })])
  const r = await runRecover(deps)
  assertEquals(r.skipped, 1)
  assertEquals(sends.length, 0)
})

Deno.test("runRecover: tenant verified sender overrides the From", async () => {
  const { deps, sends } = harness([dueRow()], {
    config: () => Promise.resolve({ tenant_id: "t-1", coupon_id: "c-1", checkout_url: "https://site.test/checkout", from_name: "Acme", from_email: "billing@acme.test", sender_verified: true }),
  })
  await runRecover(deps)
  assertEquals(sends[0].from, "Acme <billing@acme.test>")
})
