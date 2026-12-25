/**
 * /pay/razorpay/{subscription_id} — the page that brings a Razorpay buyer back to the site.
 *
 * Razorpay's hosted subscription page cannot redirect, so a ReelExport buyer who paid stayed on
 * razorpay.com (2026-11-13). This page opens Razorpay Checkout over the subscription and, on success,
 * sends the buyer to the success URL checkout-initiate stored (migration 192) — the same tagged URL
 * Stripe's success_url uses. Nothing in the link decides where the buyer goes.
 */
import { checkoutOptionsFor, isSubscriptionId, type RazorpayReturnRow } from "@/lib/razorpay-pay"

const row: RazorpayReturnRow = {
  subscription_id: "sub_Tzir8NeD3YqfMZ",
  tenant_id: "ef8688ea-cd8c-489c-ae52-0b0384fe45db",
  mode: "live",
  key_id: "rzp_live_PUBLIC",
  success_url: "https://reelexport.com/checkout/?plan=pro-monthly&paycraft_checkout=success",
  cancel_url: "https://reelexport.com/checkout/?plan=pro-monthly&paycraft_checkout=cancel",
  short_url: "https://rzp.io/rzp/abc",
  email: "buyer@example.com",
  product_name: "ReelExport Pro — monthly",
}

test("only Razorpay-shaped subscription ids are looked up", () => {
  expect(isSubscriptionId("sub_Tzir8NeD3YqfMZ")).toBe(true)
  for (const bad of ["", "../admin", "sub_", "sub_abc;drop", "pay_Tzir8NeD3YqfMZ", "sub_" + "a".repeat(60)]) {
    expect(isSubscriptionId(bad)).toBe(false)
  }
})

test("Checkout opens the stored subscription with the public key and the buyer's email", () => {
  const o = checkoutOptionsFor(row)
  expect(o.key).toBe("rzp_live_PUBLIC")
  expect(o.target).toEqual({ subscription_id: "sub_Tzir8NeD3YqfMZ" })
  expect(o.description).toBe("ReelExport Pro — monthly")
  expect(o.prefill).toEqual({ email: "buyer@example.com" })
})

test("success and dismiss go to the STORED urls — never anything from the request", () => {
  const o = checkoutOptionsFor(row)
  expect(o.successUrl).toBe(row.success_url)
  expect(o.cancelUrl).toBe(row.cancel_url)
})

test("a stored url that is not http(s) is never used as a redirect", () => {
  const o = checkoutOptionsFor({ ...row, success_url: "javascript:alert(1)", cancel_url: "data:text/html,x" })
  expect(o.successUrl).toBe(row.short_url)
  expect(o.cancelUrl).toBe(row.short_url)
})

test("no email → no prefill (never an empty string Razorpay would show)", () => {
  expect(checkoutOptionsFor({ ...row, email: null }).prefill).toEqual({})
})

test("an order (one-time product) opens Checkout over the order with its notes, restricted to UPI when chosen", () => {
  const o = checkoutOptionsFor({ ...row, subscription_id: "order_ABC12345", method: "upi", notes: { paycraft_plan: "day-pass" } })
  expect(o.target).toEqual({ order_id: "order_ABC12345", notes: { paycraft_plan: "day-pass" } })
  expect(o.oneTime).toBe(true)
  expect(o.display?.sequence).toEqual(["block.chosen"])
})

import { upiPaymentForm, upiStatus } from "@/lib/razorpay-pay"

describe("direct UPI payment", () => {
  it("an order is a plain UPI payment that carries the notes the webhook grants from", () => {
    const f = upiPaymentForm({ key: "rzp_live_x", id: "order_ABC123456", amount: 100, email: "a@b.co", contact: "+919876543210", notes: { paycraft_plan: "pass" } })
    expect(f.order_id).toBe("order_ABC123456")
    expect(f["notes[paycraft_plan]"]).toBe("pass")
    expect(f.amount).toBe("100")
    expect(f["upi[flow]"]).toBe("intent")
    expect(f.recurring).toBeUndefined()
  })
  it("a subscription authorises a UPI AutoPay mandate", () => {
    const f = upiPaymentForm({ key: "rzp_live_x", id: "sub_ABC123456", amount: 500, email: "a@b.co", contact: "+919876543210" })
    expect(f.subscription_id).toBe("sub_ABC123456")
    expect(f.recurring).toBe("1")
    expect(f["upi[type]"]).toBe("recurring")
    expect(f.order_id).toBeUndefined()
  })
  it("reads Razorpay's status answer", () => {
    expect(upiStatus({ razorpay_payment_id: "pay_1" })).toBe("paid")
    expect(upiStatus({ error: { description: "declined" } })).toBe("failed")
    expect(upiStatus({ status: "created" })).toBe("waiting")
    expect(upiStatus(null)).toBe("waiting")
  })
})

import { checkoutOptionsFor as optionsFor } from "@/lib/razorpay-pay"

describe("the method the buyer already chose", () => {
  const row = { subscription_id: "order_ABC12345", tenant_id: "t", mode: "live" as const, key_id: "rzp_live_x", success_url: "https://s.example/ok", cancel_url: "https://s.example/no", short_url: "https://s.example/p", email: "a@b.co", product_name: "Pass" }
  it("opens Razorpay on that method, and only that method, when email and phone are known", () => {
    const o = optionsFor({ ...row, method: "card", contact: "+919876543210", amount: 100 })
    expect(o.prefill).toEqual({ email: "a@b.co", contact: "+919876543210", method: "card" })
    expect(o.display?.blocks.chosen.instruments).toEqual([{ method: "card" }])
    expect(o.upiDirect).toBeNull() // the on-page QR is for UPI only
  })
  it("without a phone number Razorpay cannot preselect, so no method is prefilled", () => {
    expect(optionsFor({ ...row, method: "netbanking", contact: null }).prefill).toEqual({ email: "a@b.co" })
  })
  it("no method chosen: every method, nothing restricted", () => {
    const o = optionsFor({ ...row, method: null })
    expect(o.display).toBeNull()
  })
})
