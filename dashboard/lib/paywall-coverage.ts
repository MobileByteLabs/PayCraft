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

// deno-lint-ignore no-explicit-any
type Tree = any

/** The first `components` list that holds package cards — where a new card goes. */
function packageList(n: Tree): Tree[] | null {
  if (Array.isArray(n)) {
    if (n.some((c) => c?.type === "package")) return n
    for (const c of n) {
      const hit = packageList(c)
      if (hit) return hit
    }
  } else if (n && typeof n === "object") {
    for (const v of Object.values(n)) {
      const hit = packageList(v)
      if (hit) return hit
    }
  }
  return null
}

const hasRole = (n: Tree, role: string): boolean =>
  Array.isArray(n)
    ? n.some((c) => hasRole(c, role))
    : !!n && typeof n === "object" && ((n.type === "package" && n.package_id === role) || Object.values(n).some((v) => hasRole(v, role)))

function relabel(n: Tree, slug: string): void {
  if (Array.isArray(n)) return n.forEach((c) => relabel(c, slug))
  if (!n || typeof n !== "object") return
  if (n.type === "text" && typeof n.text_lid === "string") {
    if (n.text_lid.endsWith("_name")) n.text_lid = `${slug}_name`
    else if (n.text_lid.endsWith("_note")) n.text_lid = `${slug}_note`
  }
  Object.values(n).forEach((v) => relabel(v, slug))
}

/**
 * [workflow] with a package card for [card.role] added after the last existing card — a copy of that card
 * (so it looks like its neighbours) with its own name and note in every locale. Null when the tree already
 * has a card for the role, or has no package cards to copy (nothing to match the look of).
 */
export function addPackageCard(
  workflow: Tree,
  card: { role: string; sku: string; name: string; note: string },
): Tree | null {
  if (!workflow || typeof workflow !== "object" || hasRole(workflow, card.role)) return null
  const next = structuredClone(workflow)
  const list = packageList(next.steps)
  if (!list) return null
  const last = list.map((c) => c?.type).lastIndexOf("package")
  const copy = structuredClone(list[last])
  delete copy.is_selected_by_default
  copy.package_id = card.role
  const slug = `p_${card.sku.replace(/[^a-z0-9]+/gi, "_").toLowerCase()}`
  relabel(copy, slug)
  list.splice(last + 1, 0, copy)
  for (const strings of Object.values((next.localizations ?? {}) as Record<string, Record<string, string>>)) {
    strings[`${slug}_name`] = card.name
    strings[`${slug}_note`] = card.note
  }
  return next
}

const PERIOD: Record<string, string> = { week: "week", month: "month", quarter: "3 months", semiannual: "6 months", year: "year" }

/** The line under a card's name: what the buyer is agreeing to, in one sentence. */
export function cardNote(p: { type: string | null; interval: string | null; access_duration_hours?: number | null }): string {
  if (p.type === "subscription") return `Billed every ${PERIOD[p.interval ?? ""] ?? p.interval}. Cancel any time`
  const h = Number(p.access_duration_hours)
  if (h > 0) return `${h % 24 === 0 && h >= 48 ? `${h / 24} days` : h === 1 ? "1 hour" : `${h} hours`} of access. One-time payment, no renewal`
  return "One-time payment. No renewal"
}
