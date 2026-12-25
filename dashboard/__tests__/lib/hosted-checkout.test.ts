import { buildCheckoutView, formatPrice, inkOn, safeReturnUrl, windowLabel } from "@/lib/hosted-checkout"

const option = { id: "upi", via: "razorpay", name: "UPI", methods: [{ id: "upi", label: "UPI" }], card_brands: [], international: false, note: null, summary: "UPI", recommended: true, checkout: "server", url: null }
const config = {
  app_name: "Status Saver",
  locale: "IN",
  paywall: { hero_title: "Status Saver Pro", primary_color: "#128C7E", value_props: [{ icon: "check", title: "No ads" }, "Auto-save"], terms_url: "https://x/terms" },
  products: [
    { sku: "pro-monthly", display_name: "Monthly", type: "subscription", interval: "month", trial_enabled: true, trial_duration_days: 7, resolved_price: { amount_cents: 9900, currency: "INR" }, payment_options: [option] },
    { sku: "day-pass", display_name: "Day Pass", type: "lifetime", interval: null, access_duration_hours: 24, trial_enabled: true, resolved_price: { amount_cents: 2900, currency: "INR" } },
    { sku: "no-price", display_name: "Broken", type: "subscription", interval: "year" },
  ],
}

test("a subscription shows its price, period, trial and the server's payment options", () => {
  const v = buildCheckoutView(config, "pro-monthly")
  if ("error" in v) throw new Error(v.error)
  expect(v).toMatchObject({ brand: "Status Saver", planName: "Monthly", price: "₹99", period: "month", trialDays: 7, currency: "INR", accent: "#128C7E", features: ["No ads", "Auto-save"] })
  expect(v.options).toEqual([option])
})

test("a timed pass is one payment with a window and never a trial", () => {
  const v = buildCheckoutView(config, "day-pass")
  if ("error" in v) throw new Error(v.error)
  expect(v).toMatchObject({ price: "₹29", period: null, accessWindow: "24 hours", trialDays: 0, options: [] })
})

test("an unknown or unpriced plan is refused rather than rendered", () => {
  expect(buildCheckoutView(config, "nope")).toEqual({ error: "product_not_found" })
  expect(buildCheckoutView(config, "no-price")).toEqual({ error: "no_price" })
})

test("prices use the currency's own digits", () => {
  expect(formatPrice(999, "USD", "en-US")).toBe("$9.99")
  expect(formatPrice(1000, "USD", "en-US")).toBe("$10")
  expect(formatPrice(500, "JPY", "en-JP")).toBe("¥500")
})

test("window labels", () => {
  expect(windowLabel(24)).toBe("24 hours")
  expect(windowLabel(72)).toBe("3 days")
  expect(windowLabel(1)).toBe("1 hour")
})

test("only an https page (or localhost) is offered as the way back", () => {
  expect(safeReturnUrl("https://app.example/x")?.host).toBe("app.example")
  expect(safeReturnUrl("http://localhost:3000/x")?.host).toBe("localhost:3000")
  expect(safeReturnUrl("http://evil.example/")).toBeNull()
  expect(safeReturnUrl("javascript:alert(1)")).toBeNull()
  expect(safeReturnUrl("")).toBeNull()
})

test("ink colour contrasts with the app's accent", () => {
  expect(inkOn("#128C7E")).toBe("#FFFFFF")
  expect(inkOn("#FFE066")).toBe("#111111")
})

import { checkoutEventBody } from "@/lib/hosted-checkout"

describe("checkoutEventBody", () => {
  const base = { apiKey: "pk_abc12345", deviceRef: "d1", sku: "pro-monthly", at: 1700000000000 }

  it("is a web funnel event the events endpoint accepts, with no email in it", () => {
    const b = checkoutEventBody({ ...base, test: true, name: "paycraft_checkout_start", currency: "INR", provider: "upi" })
    expect(b).toEqual({
      apiKey: "pk_abc12345",
      deviceRef: "d1",
      mode: "test",
      events: [{ name: "paycraft_checkout_start", step: "hosted_checkout", platform: "web", trigger: "hosted_checkout", sku: "pro-monthly", currency: "INR", provider: "upi", at: 1700000000000 }],
    })
    expect(JSON.stringify(b)).not.toContain("@")
  })

  it("the return lands on its own step, and live mode sends no mode", () => {
    const b = checkoutEventBody({ ...base, test: false, name: "paycraft_checkout_return", reason: "success" })
    expect(b.events[0].step).toBe("result")
    expect(b.events[0].reason).toBe("success")
    expect("mode" in b).toBe(false)
  })
})

import { ownSite } from "@/lib/hosted-checkout"

describe("ownSite", () => {
  const paywall = { terms_url: "https://www.reelexport.com/terms/", privacy_url: null }
  it("is the app's own site: the host its terms live on, or a subdomain of it", () => {
    expect(ownSite(new URL("https://reelexport.com/app?x=1"), paywall)).toBe(true)
    expect(ownSite(new URL("https://app.reelexport.com/done"), paywall)).toBe(true)
  })
  it("is not: another site, a lookalike, plain http, or an app with no site on file", () => {
    expect(ownSite(new URL("https://evil.example/"), paywall)).toBe(false)
    expect(ownSite(new URL("https://notreelexport.com/"), paywall)).toBe(false)
    expect(ownSite(new URL("http://reelexport.com/"), paywall)).toBe(false)
    expect(ownSite(new URL("https://reelexport.com/"), { terms_url: null })).toBe(false)
    expect(ownSite(null, paywall)).toBe(false)
    // PayCraft's default legal pages do not make PayCraft's host the app's site
    expect(ownSite(new URL("https://pay.example/x"), { terms_url: "https://pay.example/legal/terms" }, "pay.example")).toBe(false)
  })
  it("the registered site counts", () => {
    expect(ownSite(new URL("https://desk.example/app"), { site_url: "https://desk.example" }, "pay.example")).toBe(true)
  })
})
