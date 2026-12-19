import { type ProductSyncRow, syncGapHeadline, unsyncedSellable } from "@/lib/sync-coverage"

const row = (o: Partial<ProductSyncRow>): ProductSyncRow => ({ id: "p", sku: "sku", active: true, sync_status: "synced", sync_state: null, ...o })

describe("unsyncedSellable — the dead-lane set", () => {
  it("a fully-synced active product is not a gap", () => {
    expect(unsyncedSellable([row({ sync_status: "synced" })])).toEqual([])
  })
  it("an active product not synced lists the providers that haven't landed (skipped excluded)", () => {
    const gaps = unsyncedSellable([row({
      id: "p1", sku: "pro-weekly", sync_status: "partial",
      sync_state: { stripe: { status: "synced" }, razorpay: { status: "skipped" }, google_play: { status: "failed" } },
    })])
    expect(gaps).toHaveLength(1)
    expect(gaps[0].providers_unsynced).toEqual(["google_play"]) // synced + skipped are not dead lanes
  })
  it("pending/unknown providers count as unsynced", () => {
    const gaps = unsyncedSellable([row({ sync_status: "pending", sync_state: { google_play: { status: "pending" }, stripe: {} } })])
    expect(gaps[0].providers_unsynced).toEqual(["google_play", "stripe"])
  })
  it("inactive products are ignored", () => {
    expect(unsyncedSellable([row({ active: false, sync_status: "failed" })])).toEqual([])
  })
})

describe("syncGapHeadline", () => {
  it("null when clean", () => expect(syncGapHeadline([])).toBeNull())
  it("names the plan + lane for one gap", () => {
    const h = syncGapHeadline([{ product_id: "p", sku: "pro-weekly", sync_status: "partial", providers_unsynced: ["google_play"] }])
    expect(h).toContain("pro-weekly")
    expect(h).toContain("google_play")
  })
  it("counts many", () => {
    const h = syncGapHeadline([
      { product_id: "a", sku: "a", sync_status: "failed", providers_unsynced: ["google_play"] },
      { product_id: "b", sku: "b", sync_status: "pending", providers_unsynced: ["stripe"] },
    ])
    expect(h).toContain("2 active products")
  })
})
