import { paywallGapFor, paywallGapHeadline, type PaywallGap } from "@/lib/paywall-coverage"

const weekly: PaywallGap = {
  product_id: "eb2c2f2a-8168-4cd9-88f6-9a0434e629e2",
  sku: "pro-weekly",
  display_name: "Pro Weekly",
  interval: "week",
  role_identifier: "$rc_weekly",
  reason: "pro-weekly is sellable but not on your paywall — the published tree has no $rc_weekly package card.",
}
const lifetime: PaywallGap = { ...weekly, product_id: "l1", sku: "pro-lifetime", interval: null, role_identifier: "$rc_lifetime" }

describe("paywall coverage", () => {
  it("says nothing when every sellable product is on the published paywall", () => {
    expect(paywallGapHeadline([])).toBeNull()
  })

  it("names the one product that is sellable but not rendered", () => {
    expect(paywallGapHeadline([weekly])).toBe("pro-weekly is sellable but not on your paywall")
  })

  it("counts several", () => {
    expect(paywallGapHeadline([weekly, lifetime])).toBe("2 products are sellable but not on your paywall")
  })

  it("finds the gap for a product just created, and none for a rendered one", () => {
    expect(paywallGapFor([weekly, lifetime], weekly.product_id)).toBe(weekly)
    expect(paywallGapFor([weekly], "rendered-product")).toBeNull()
    expect(paywallGapFor(null, weekly.product_id)).toBeNull()
  })
})
