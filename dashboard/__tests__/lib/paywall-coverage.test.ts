import { addPackageCard, cardNote, paywallGapFor, paywallGapHeadline, type PaywallGap } from "@/lib/paywall-coverage"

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

describe("addPackageCard", () => {
  const card = (role: string, lid: string, extra = {}) => ({
    type: "package", package_id: role, ...extra,
    stack: { type: "stack", components: [{ type: "text", text_lid: `${lid}_name` }, { type: "text", text_lid: "v_price" }, { type: "text", text_lid: `${lid}_note` }] },
  })
  const tree = () => ({
    schema_version: 1,
    steps: [{ id: "paywall", components_config: { type: "stack", components: [{ type: "text", text_lid: "hero_title" }, card("$rc_annual", "annual", { is_selected_by_default: true }), card("$rc_monthly", "monthly"), { type: "button" }] } }],
    localizations: { en_US: { annual_name: "Yearly", monthly_name: "Monthly" }, hi_IN: { annual_name: "Varshik" } },
  })
  const pass = { role: "$rc_lifetime", sku: "day-pass", name: "Day Pass", note: "24 hours of access" }

  it("adds a copy of the last card after it, with its own strings in every locale", () => {
    const before = tree()
    const out = addPackageCard(before, pass)
    const list = out.steps[0].components_config.components
    expect(list.map((c: { package_id?: string; type: string }) => c.package_id ?? c.type)).toEqual(["text", "$rc_annual", "$rc_monthly", "$rc_lifetime", "button"])
    expect(list[3].is_selected_by_default).toBeUndefined()
    expect(list[3].stack.components.map((c: { text_lid: string }) => c.text_lid)).toEqual(["p_day_pass_name", "v_price", "p_day_pass_note"])
    expect(out.localizations.en_US.p_day_pass_name).toBe("Day Pass")
    expect(out.localizations.hi_IN.p_day_pass_note).toBe("24 hours of access")
    expect(before).toEqual(tree()) // the input is not touched
  })

  it("does nothing when the role already has a card, or there are no cards to copy", () => {
    expect(addPackageCard(tree(), { ...pass, role: "$rc_monthly" })).toBeNull()
    expect(addPackageCard({ steps: [{ components_config: { components: [{ type: "text" }] } }] }, pass)).toBeNull()
    expect(addPackageCard(null, pass)).toBeNull()
  })

  it("cardNote says what the buyer agrees to", () => {
    expect(cardNote({ type: "subscription", interval: "month" })).toBe("Billed every month. Cancel any time")
    expect(cardNote({ type: "one_time", interval: null, access_duration_hours: 24 })).toBe("24 hours of access. One-time payment, no renewal")
    expect(cardNote({ type: "one_time", interval: null, access_duration_hours: 72 })).toBe("3 days of access. One-time payment, no renewal")
    expect(cardNote({ type: "one_time", interval: null })).toBe("One-time payment. No renewal")
  })
})
