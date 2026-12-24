/**
 * Per-PLATFORM reach synthesis — the single surface behind "Android is registered and synced; iOS is
 * NOT registered, here is the flow to connect it."
 *
 * PayCraft already knows, per PROVIDER: is_active, live_ready/test_ready, human_action (readiness RPC);
 * whether the store app is published (store-liveness); and whether each product landed (sync_state).
 * Those are three disjoint surfaces keyed by provider. An app owner thinks in PLATFORMS — Android, iOS,
 * web — so this composes the three into one row per platform with a single reach verdict and, when a
 * platform isn't reachable, the exact credentials that would connect it (platform-requirements).
 *
 * The whole point: a platform PayCraft can't reach is `not_registered` + a connect flow, NEVER an error.
 * "failed" is reserved for a credential that is present but genuinely rejected (`needs_attention`).
 *
 * Pure function — inputs are already-fetched rows, so it is unit-testable and the route is the only
 * thing that talks to the DB.
 */
import { type Platform, platformForProvider, platformLabel, requirementsFor, type PlatformRequirements } from "@/lib/platform-requirements"
import type { ProductSyncRow } from "@/lib/sync-coverage"

/** One provider's per-mode readiness (subset of tenant_providers_mode_readiness we consume). */
export interface ProviderReadiness {
  provider: string
  is_active: boolean
  live_ready: boolean
  test_ready: boolean
  human_action: string | null
}

/** Store-liveness for a native store (subset of StoreLiveness). */
export interface Liveness {
  status: "live" | "not-published" | "unknown"
  message: string
  url: string
}

export type PlatformReach = "live" | "connected" | "not_registered" | "needs_attention"

export interface PlatformStatus {
  platform: Platform
  label: string
  reach: PlatformReach
  /** A provider for this platform is connected (is_active). */
  connected: boolean
  transactable: { live: boolean; test: boolean }
  /** Native stores only: is the app published on the public storefront? null for web / unknown. */
  app_published: boolean | null
  products: { synced: number; total: number }
  providers: string[]
  /** One-line operator-facing status. */
  message: string
  /** The single next action, or null when the platform is live. */
  next_action: string | null
  /** Present only when reach === "not_registered": what to supply to connect it. */
  requirements: PlatformRequirements | null
  /** Where to go to connect / fix. */
  connect_url: string | null
}

export interface PlatformStatusInputs {
  providers: ProviderReadiness[]
  liveness: { android?: Liveness | null; ios?: Liveness | null }
  products: ProductSyncRow[]
  /** Tenant app identifiers — presence signals intent to sell on that native platform even before connect. */
  identifiers: { package_name?: string | null; bundle_id?: string | null }
}

const OK_SYNC = new Set(["synced", "ok", "skipped"])

/** Count active products landed on at least one provider key for this platform. */
function syncedCount(products: ProductSyncRow[], providerKeys: string[]): { synced: number; total: number } {
  const active = products.filter((p) => p.active)
  const keys = new Set(providerKeys)
  const synced = active.filter((p) => {
    const state = p.sync_state ?? {}
    // native: the single store key; web: landed on ANY connected PSP.
    return Object.entries(state).some(([prov, v]) => keys.has(prov) && OK_SYNC.has(v?.status ?? "unknown"))
  }).length
  return { synced, total: active.length }
}

function deriveOne(
  platform: Platform,
  rows: ProviderReadiness[],
  liveness: Liveness | null | undefined,
  products: ProductSyncRow[],
  hasIdentifier: boolean,
): PlatformStatus | null {
  const providers = rows.map((r) => r.provider)
  const active = rows.filter((r) => r.is_active)
  const connected = active.length > 0
  const native = platform !== "web"

  // Not applicable at all: no provider row AND (for native) no identifier AND (for web) no PSP ever seen.
  if (rows.length === 0 && !connected && !hasIdentifier) return null

  const transactable = {
    live: active.some((r) => r.live_ready),
    test: active.some((r) => r.test_ready),
  }
  const app_published = native ? (liveness?.status === "live" ? true : liveness?.status === "not-published" ? false : null) : null
  const products_synced = syncedCount(products, providers.length ? providers : requirementsFor(platform).providers)

  // --- not connected: the "not registered" case the whole surface exists for ---
  if (!connected) {
    const req = requirementsFor(platform)
    return {
      platform,
      label: platformLabel(platform),
      reach: "not_registered",
      connected: false,
      transactable,
      app_published,
      products: products_synced,
      providers,
      message: `${platformLabel(platform)} is not registered yet.`,
      next_action: `Connect ${platformLabel(platform)}: ${req.credentials.filter((c) => c.required).map((c) => c.label).join(", ")}.`,
      requirements: req,
      connect_url: req.connect_path,
    }
  }

  // --- connected but a present credential is rejected / not ready: the genuine "failed" case ---
  const blocked = active.find((r) => r.human_action)
  if (!transactable.live && !transactable.test && blocked) {
    return {
      platform, label: platformLabel(platform), reach: "needs_attention", connected: true, transactable,
      app_published, products: products_synced, providers,
      message: `${platformLabel(platform)} is connected but can't transact yet.`,
      next_action: blocked.human_action,
      requirements: null,
      connect_url: requirementsFor(platform).connect_path,
    }
  }

  // --- connected, native app not published: product exists, activation is gated on publishing ---
  if (native && app_published === false) {
    return {
      platform, label: platformLabel(platform), reach: "connected", connected: true, transactable,
      app_published, products: products_synced, providers,
      message: `${platformLabel(platform)} is connected; the app isn't published on the store yet.`,
      next_action: liveness?.message ?? "Publish your app on the store, then re-sync.",
      requirements: null,
      connect_url: requirementsFor(platform).connect_path,
    }
  }

  // --- connected, transactable, but nothing synced: one sync away from live ---
  if (products_synced.total > 0 && products_synced.synced === 0) {
    return {
      platform, label: platformLabel(platform), reach: "connected", connected: true, transactable,
      app_published, products: products_synced, providers,
      message: `${platformLabel(platform)} is connected; no products are synced to it yet.`,
      next_action: "Sync your products to this platform.",
      requirements: null,
      connect_url: requirementsFor(platform).connect_path,
    }
  }

  // --- live: connected, transactable, app published (native) and at least one product landed ---
  return {
    platform, label: platformLabel(platform), reach: "live", connected: true, transactable,
    app_published, products: products_synced, providers,
    message:
      `${platformLabel(platform)} is live — ${products_synced.synced}/${products_synced.total} product(s) synced` +
      (native ? ", app published" : "") + ".",
    next_action: null,
    requirements: null,
    connect_url: null,
  }
}

export interface PlatformReport {
  platforms: PlatformStatus[]
  summary: {
    reached: Platform[]
    not_registered: Platform[]
    needs_attention: Platform[]
    /** A one-line headline suitable for a reconcile banner. */
    headline: string
  }
}

/**
 * Compose per-platform reach. Groups provider readiness by platform, overlays store-liveness and
 * product sync, and returns one row per applicable platform plus a reach-what-you-can summary.
 */
export function derivePlatformStatus(input: PlatformStatusInputs): PlatformReport {
  const byPlatform = new Map<Platform, ProviderReadiness[]>()
  for (const r of input.providers) {
    const p = platformForProvider(r.provider)
    ;(byPlatform.get(p) ?? byPlatform.set(p, []).get(p)!).push(r)
  }

  const order: Platform[] = ["android", "ios", "web"]
  const hasId: Record<Platform, boolean> = {
    android: !!input.identifiers.package_name,
    ios: !!input.identifiers.bundle_id,
    web: false,
  }

  const platforms: PlatformStatus[] = []
  for (const p of order) {
    const rows = byPlatform.get(p) ?? []
    const live = p === "android" ? input.liveness.android : p === "ios" ? input.liveness.ios : null
    const row = deriveOne(p, rows, live, input.products, hasId[p])
    if (row) platforms.push(row)
  }

  const reached = platforms.filter((p) => p.reach === "live").map((p) => p.platform)
  const not_registered = platforms.filter((p) => p.reach === "not_registered").map((p) => p.platform)
  const needs_attention = platforms.filter((p) => p.reach === "needs_attention").map((p) => p.platform)

  const livePart = reached.length ? `${reached.map(platformLabel).join(", ")} live` : "nothing live yet"
  const pendingPart =
    not_registered.length || needs_attention.length
      ? ` — ${[...not_registered, ...needs_attention].map(platformLabel).join(", ")} need setup`
      : ""
  return { platforms, summary: { reached, not_registered, needs_attention, headline: `${livePart}${pendingPart}.` } }
}
