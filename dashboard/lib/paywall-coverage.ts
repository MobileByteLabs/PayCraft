/**
 * Paywall coverage (migration 234): active subscription / lifetime products whose package role has no `package`
 * node in the PUBLISHED tree — sellable, synced to every provider, and invisible to buyers. Reels Downloader's
 * `pro-weekly` sat like that for a day with every readiness row green (2026-12-04).
 *
 * One row per `tenant_paywall_coverage(p_tenant_id)`; `reason` is the server's sentence, shown as written.
 */
export type PaywallGap = {
  product_id: string
  sku: string
  display_name: string
  interval: string | null
  role_identifier: string
  reason: string
}

/** The banner headline for a set of gaps; null when there is nothing to say. */
export function paywallGapHeadline(gaps: readonly PaywallGap[]): string | null {
  if (gaps.length === 0) return null
  if (gaps.length === 1) return `${gaps[0].sku} is sellable but not on your paywall`
  return `${gaps.length} products are sellable but not on your paywall`
}

/** The gap for one product, or null when the published tree renders it. */
export function paywallGapFor(gaps: readonly PaywallGap[] | null | undefined, productId: string): PaywallGap | null {
  return gaps?.find((g) => g.product_id === productId) ?? null
}
