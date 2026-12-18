/**
 * Sync-status gate (paycraft-provider-product-sync slice 3). Readiness already answers "can we charge" (provider
 * rows) and "can a buyer see it" (paywall_gaps, migration 234). This answers the third question that sank reels:
 * "is the product actually SYNCED to the provider the buyer will use?" An active product whose rollup
 * `sync_status` isn't `synced` is sellable-but-dead on at least one lane — surfaced here so CI / the dashboard
 * can block or flag it instead of the SDK offering a plan that can't be bought.
 */

export interface ProductSyncRow {
  id: string
  sku: string
  active: boolean
  sync_status: string
  sync_state: Record<string, { status?: string }> | null
}

export type SyncGap = {
  product_id: string
  sku: string
  sync_status: string
  /** Connected providers this product has NOT landed on (excludes `skipped` — a provider that deliberately
   * doesn't apply to this product, e.g. Razorpay for a non-INR-only plan, is not a dead lane). */
  providers_unsynced: string[]
}

// A per-provider state that counts as "landed". Anything else on a provider the product carries state for
// (pending / syncing / failed / unknown) is an unsynced lane.
const OK = new Set(["synced", "ok", "skipped"])

/** Active products not fully synced — the dead-lane set. An all-synced catalogue returns []. */
export function unsyncedSellable(products: readonly ProductSyncRow[]): SyncGap[] {
  const gaps: SyncGap[] = []
  for (const p of products) {
    if (!p.active) continue
    if (p.sync_status === "synced") continue
    const unsynced = Object.entries(p.sync_state ?? {})
      .filter(([, v]) => !OK.has(v?.status ?? "unknown"))
      .map(([provider]) => provider)
      .sort()
    gaps.push({ product_id: p.id, sku: p.sku, sync_status: p.sync_status, providers_unsynced: unsynced })
  }
  return gaps
}

/** Banner headline for a set of sync gaps; null when everything is synced. */
export function syncGapHeadline(gaps: readonly SyncGap[]): string | null {
  if (gaps.length === 0) return null
  if (gaps.length === 1) {
    const g = gaps[0]
    const where = g.providers_unsynced.length ? ` on ${g.providers_unsynced.join(", ")}` : ""
    return `${g.sku} is active but not synced to its provider${where} — buyers can't complete this plan`
  }
  return `${gaps.length} active products aren't synced to a connected provider — buyers can't complete them`
}
