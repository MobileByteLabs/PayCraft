// Per-platform reach synthesis: the surface that must say "Android live; iOS not registered + here's
// the flow" instead of a blanket "failed". These pin the four reach verdicts and the never-fail rule.
import { derivePlatformStatus, type PlatformStatusInputs, type ProviderReadiness } from "@/lib/platform-status"
import type { ProductSyncRow } from "@/lib/sync-coverage"

const play = (o: Partial<ProviderReadiness> = {}): ProviderReadiness =>
  ({ provider: "google_play", is_active: true, live_ready: true, test_ready: true, human_action: null, ...o })
const appstore = (o: Partial<ProviderReadiness> = {}): ProviderReadiness =>
  ({ provider: "app_store", is_active: true, live_ready: true, test_ready: true, human_action: null, ...o })
const stripe = (o: Partial<ProviderReadiness> = {}): ProviderReadiness =>
  ({ provider: "stripe", is_active: true, live_ready: true, test_ready: true, human_action: null, ...o })

const prod = (o: Partial<ProductSyncRow> & { state: Record<string, string> }): ProductSyncRow => ({
  id: o.id ?? "p1", sku: o.sku ?? "pro-monthly", active: o.active ?? true,
  sync_status: o.sync_status ?? "synced",
  sync_state: Object.fromEntries(Object.entries(o.state).map(([k, v]) => [k, { status: v }])),
})

const base: PlatformStatusInputs = { providers: [], liveness: {}, products: [], identifiers: {} }

describe("derivePlatformStatus", () => {
  it("the headline case: Android reached+synced, iOS not registered with a connect flow", () => {
    const r = derivePlatformStatus({
      ...base,
      providers: [play(), appstore({ is_active: false, live_ready: false, test_ready: false })],
      liveness: { android: { status: "live", message: "live", url: "x" } },
      products: [prod({ state: { google_play: "synced" } })],
      identifiers: { package_name: "com.x.app", bundle_id: "com.x.app" },
    })
    const android = r.platforms.find((p) => p.platform === "android")!
    const ios = r.platforms.find((p) => p.platform === "ios")!
    expect(android.reach).toBe("live")
    expect(ios.reach).toBe("not_registered")
    // The flow: iOS carries the exact credentials to supply + where to connect them.
    expect(ios.requirements?.credentials.some((c) => c.key === "iap_key_p8")).toBe(true)
    expect(ios.connect_url).toBe("/providers/app-store")
    expect(r.summary.reached).toContain("android")
    expect(r.summary.not_registered).toContain("ios")
  })

  it("never calls an unreachable platform an error — not_registered is distinct from needs_attention", () => {
    // app_store row absent entirely, but a bundle id signals intent → reported, not silently dropped, not failed.
    const r = derivePlatformStatus({ ...base, providers: [play()], identifiers: { bundle_id: "com.x.app" },
      liveness: { android: { status: "live", message: "", url: "" } }, products: [prod({ state: { google_play: "synced" } })] })
    const ios = r.platforms.find((p) => p.platform === "ios")!
    expect(ios.reach).toBe("not_registered")
    expect(ios.requirements).not.toBeNull()
  })

  it("connected but app unpublished is 'connected' with a publish action, not live", () => {
    const r = derivePlatformStatus({ ...base, providers: [play()],
      liveness: { android: { status: "not-published", message: "publish it", url: "u" } },
      products: [prod({ state: { google_play: "synced" } })], identifiers: { package_name: "com.x" } })
    const android = r.platforms.find((p) => p.platform === "android")!
    expect(android.reach).toBe("connected")
    expect(android.app_published).toBe(false)
    expect(android.next_action).toContain("publish")
  })

  it("connected with a rejected credential is needs_attention (the genuine failure)", () => {
    const r = derivePlatformStatus({ ...base,
      providers: [play({ live_ready: false, test_ready: false, human_action: "service account lacks the subscriptions permission" })],
      identifiers: { package_name: "com.x" } })
    const android = r.platforms.find((p) => p.platform === "android")!
    expect(android.reach).toBe("needs_attention")
    expect(android.next_action).toContain("permission")
  })

  it("web is live on one connected PSP with a synced product; omitted when no PSP and no intent", () => {
    const withWeb = derivePlatformStatus({ ...base, providers: [stripe()], products: [prod({ state: { stripe: "synced" } })] })
    expect(withWeb.platforms.find((p) => p.platform === "web")!.reach).toBe("live")

    const noWeb = derivePlatformStatus({ ...base, providers: [play()], identifiers: { package_name: "com.x" },
      liveness: { android: { status: "live", message: "", url: "" } }, products: [prod({ state: { google_play: "synced" } })] })
    expect(noWeb.platforms.find((p) => p.platform === "web")).toBeUndefined()
  })

  it("connected + transactable but nothing synced yet is 'connected', one sync from live", () => {
    const r = derivePlatformStatus({ ...base, providers: [play()],
      liveness: { android: { status: "live", message: "", url: "" } },
      products: [prod({ state: { google_play: "pending" } })], identifiers: { package_name: "com.x" } })
    const android = r.platforms.find((p) => p.platform === "android")!
    expect(android.reach).toBe("connected")
    expect(android.next_action).toContain("Sync")
  })
})
