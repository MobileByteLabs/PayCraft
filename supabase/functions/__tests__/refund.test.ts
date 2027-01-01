// Run: deno test -A supabase/functions/__tests__/refund.test.ts
//
// M3 (refund visibility): a PSP refund alerts the owner and changes no entitlement (operator policy).
// refundAlertDraft builds that owner alert — kind "refund", a stable per-refund dedupe key, and a body
// that names what to trace it by and states access was not auto-changed.
import { assert, assertEquals } from "https://deno.land/std@0.224.0/assert/mod.ts"
import { chargebackAlertDraft, refundAlertDraft } from "../_shared/refund.ts"

Deno.test("subscription refund: kind, dedupe, amount, and the no-auto-change notice", () => {
  const d = refundAlertDraft({
    provider: "paddle", tenantId: "t1", subscriptionRef: "sub_123",
    paymentRef: "txn_9", amountMinor: 1999, currency: "usd", isFull: true, mode: "live",
  })
  assertEquals(d.kind, "refund")
  assertEquals(d.tenantId, "t1")
  assertEquals(d.dedupeKey, "refund:paddle:sub_123") // subscription ref wins for the key
  assert(d.title.includes("19.99 USD"))
  assert(d.body.includes("sub_123"))
  assert(d.body.toLowerCase().includes("not changed automatically"))
  assertEquals(d.payload?.subscription_ref, "sub_123")
})

Deno.test("partial refund is labelled, and keys off the payment ref when no subscription ref", () => {
  const d = refundAlertDraft({ provider: "razorpay", tenantId: "t1", paymentRef: "pay_abc", amountMinor: 500, currency: "inr", isFull: false })
  assert(d.title.startsWith("Partial refund"))
  assertEquals(d.dedupeKey, "refund:razorpay:pay_abc")
})

Deno.test("missing amount and refs degrade safely (no crash, 'unknown' key)", () => {
  const d = refundAlertDraft({ provider: "paypal", tenantId: null })
  assertEquals(d.dedupeKey, "refund:paypal:unknown")
  assertEquals(d.tenantId, "") // deliverAlert gets an empty tenant rather than null
  assert(!d.title.includes("NaN") && !d.title.includes("undefined"))
})

Deno.test("chargeback: own kind + dedupe, critical, respond-by surfaced, access-not-changed notice", () => {
  const by = new Date("2026-12-31T00:00:00Z")
  const d = chargebackAlertDraft({
    provider: "stripe", tenantId: "t1", paymentRef: "ch_1", amountMinor: 4999, currency: "usd",
    disputeStatus: "needs_response", respondBy: by, mode: "live",
  })
  assertEquals(d.kind, "chargeback")
  assertEquals(d.severity, "critical")
  assertEquals(d.dedupeKey, "chargeback:stripe:ch_1") // payment/charge ref wins for a dispute
  assert(d.title.includes("49.99 USD"))
  assert(d.body.includes("2026-12-31"))
  assert(d.body.toLowerCase().includes("not changed automatically"))
  assertEquals(d.payload?.dispute_status, "needs_response")
})
