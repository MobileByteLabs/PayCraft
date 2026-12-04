// The web lane's attempt row follows the paywall funnel (syncAttemptFromFunnelEvent). Measured 2026-12-04 on the
// same SDK: a Razorpay checkout (through checkout-initiate) appeared in paycraft_attempts, a Stripe payment-link
// checkout never did — nothing opened a row for it, although both sent identical funnel events.
import { assertEquals } from "https://deno.land/std@0.224.0/assert/mod.ts"
import { syncAttemptFromFunnelEvent, transitionAttempt } from "../_shared/payment-attempts.ts"
import { FakeAttemptDb } from "./_fake-attempt-db.ts"

const T = "tenant-1"
const AT = "2026-12-04T12:01:09.818Z"
const start = (provider: string, attemptId = "1796385669818-c45593826bc4f971") => ({
  attemptId,
  event: "paycraft_checkout_start",
  provider,
  sku: "pro-quarterly",
  failure: null,
  at: AT,
})

Deno.test("a web checkout_start opens the attempt as started, keyed on the SDK's id, for the device", async () => {
  const db = new FakeAttemptDb()
  assertEquals(await syncAttemptFromFunnelEvent(db, T, "live", "device-ref-1", start("stripe")), "opened")
  const row = db.attempt("1796385669818-c45593826bc4f971")!
  assertEquals(row.state, "started")
  assertEquals(row.provider, "stripe")
  assertEquals(row.plan, "pro-quarterly")
  assertEquals(row.app_user_id, "device-ref-1")
  assertEquals(row.mode, "live")
  assertEquals(row.correlation, "exact")
})

Deno.test("a second checkout_start for the same attempt (a retry, a re-sent batch) changes nothing", async () => {
  const db = new FakeAttemptDb()
  await syncAttemptFromFunnelEvent(db, T, "live", "device-ref-1", start("stripe"))
  assertEquals(await syncAttemptFromFunnelEvent(db, T, "live", "device-ref-1", start("stripe")), "none")
  assertEquals(db.tables.checkout_attempts.length, 1)
})

Deno.test("checkout-initiate's own transition still moves a funnel-opened Razorpay attempt to checkout_opened", async () => {
  const db = new FakeAttemptDb()
  await syncAttemptFromFunnelEvent(db, T, "live", "device-ref-1", start("razorpay"))
  assertEquals(await transitionAttempt(db, "1796385669818-c45593826bc4f971", "checkout_opened", { provider_session_id: "sub_1" }), true)
  assertEquals(db.attempt("1796385669818-c45593826bc4f971")!.state, "checkout_opened")
})

Deno.test("store lanes are left to record_store_attempt: no row for Play or the App Store", async () => {
  const db = new FakeAttemptDb()
  assertEquals(await syncAttemptFromFunnelEvent(db, T, "live", "device-ref-1", start("google_play")), "none")
  assertEquals(await syncAttemptFromFunnelEvent(db, T, "live", "device-ref-1", start("app_store")), "none")
  assertEquals(db.tables.checkout_attempts.length, 0)
})

Deno.test("no identity at all → nothing is opened (checkout_attempts_who)", async () => {
  const db = new FakeAttemptDb()
  assertEquals(await syncAttemptFromFunnelEvent(db, T, "live", null, start("stripe")), "none")
})

Deno.test("purchase_fail closes the open attempt failed under its own class — the OS refusing to open the page", async () => {
  const db = new FakeAttemptDb()
  await syncAttemptFromFunnelEvent(db, T, "test", "device-ref-1", start("stripe"))
  const r = await syncAttemptFromFunnelEvent(db, T, "test", "device-ref-1", {
    attemptId: "1796385669818-c45593826bc4f971",
    event: "paycraft_purchase_fail",
    provider: null,
    sku: "pro-quarterly",
    failure: { stage: "sdk", error_class: "url_open", error_code: "os_refused", error_message: "the OS refused to open the payment page" },
    at: AT,
  })
  assertEquals(r, "failed")
  const row = db.attempt("1796385669818-c45593826bc4f971")!
  assertEquals(row.state, "failed")
  assertEquals(row.error_class, "url_open")
  assertEquals(row.error_code, "os_refused")
  assertEquals(row.outcome, "payment_failed")
})

Deno.test("other funnel events, or a purchase_fail without a structured failure, touch nothing", async () => {
  const db = new FakeAttemptDb()
  await syncAttemptFromFunnelEvent(db, T, "live", "device-ref-1", start("stripe"))
  assertEquals(await syncAttemptFromFunnelEvent(db, T, "live", "device-ref-1", { ...start("stripe"), event: "paycraft_provider_select" }), "none")
  assertEquals(await syncAttemptFromFunnelEvent(db, T, "live", "device-ref-1", { ...start("stripe"), event: "paycraft_purchase_fail" }), "none")
  assertEquals(db.attempt("1796385669818-c45593826bc4f971")!.state, "started")
})
