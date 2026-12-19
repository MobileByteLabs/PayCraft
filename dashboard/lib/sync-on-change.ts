import type { createClient } from "@/lib/supabase-server"
import { loadProductSyncBody, runProductSync } from "@/lib/stripe-route-helper"

/**
 * Auto-sync on change (paycraft-provider-product-sync slice 2). When a provider LANE is attached to an app,
 * every active product must sync to that provider right then — not wait for the 10-min reconciler. This is the
 * reels-downloader class: connect Google Play → each product's Play in-app product is created and
 * `play_product_id` written → the SDK can launch + reconcile the Android purchase. Dashboard product CREATE
 * already syncs inline (api/products/route.ts); this fills the attach gap.
 *
 * Reuses the SAME primitive as the drain + the reconciler (`runProductSync`, `onlyProvider` scoped to the lane
 * just connected), so one product's other providers are untouched. Idempotent. Truth is read back from the
 * per-provider verdict in `sync_state`, never "the call didn't throw".
 */

type DB = ReturnType<typeof createClient>
type Provider = "stripe" | "razorpay" | "cashfree" | "google_play" | "app_store"

export interface SyncOnChangeDeps {
  load: typeof loadProductSyncBody
  sync: typeof runProductSync
}
const DEFAULT_DEPS: SyncOnChangeDeps = { load: loadProductSyncBody, sync: runProductSync }

export interface SyncToProviderResult {
  provider: string
  products: number
  synced: number
  skipped: number
  failed: number
  errors: string[]
}

/** Push every active product of [tenantId] to [provider] alone. Best-effort per product; never throws. */
export async function syncAllToProvider(
  db: DB,
  tenantId: string,
  provider: string,
  runId: string,
  deps: SyncOnChangeDeps = DEFAULT_DEPS,
): Promise<SyncToProviderResult> {
  const out: SyncToProviderResult = { provider, products: 0, synced: 0, skipped: 0, failed: 0, errors: [] }
  const KNOWN: Provider[] = ["stripe", "razorpay", "cashfree", "google_play", "app_store"]
  if (!KNOWN.includes(provider as Provider)) {
    out.errors.push(`unknown provider ${provider}`)
    return out
  }
  const { data: prods, error } = await db.from("tenant_products").select("id,sku").eq("tenant_id", tenantId).eq("active", true)
  if (error) {
    out.errors.push(`load products: ${error.message}`)
    return out
  }
  out.products = (prods ?? []).length
  for (const row of prods ?? []) {
    const id = (row as { id: string }).id
    const sku = (row as { sku: string }).sku
    try {
      const loaded = await deps.load(db, tenantId, id)
      if (!loaded) {
        out.errors.push(`${sku}: product row vanished`)
        continue
      }
      const p = loaded.product
      await deps.sync(db, {
        tenantId,
        productId: id,
        body: loaded.body,
        productName: p.display_name ?? p.sku,
        runId,
        onlyProvider: provider as Provider,
        existingStripeProductId: p.stripe_product_id ?? undefined,
        existingPrices: p.stripe_price_id_by_currency ?? undefined,
        existingStripeProductIdTest: p.stripe_product_id_test ?? undefined,
        existingPricesTest: p.stripe_price_id_by_currency_test ?? undefined,
        existingRazorpayPlanIds: p.razorpay_plan_id_by_currency ?? undefined,
        existingRazorpayPlanIdsTest: p.razorpay_plan_id_by_currency_test ?? undefined,
        existingPlayProductId: p.play_product_id ?? undefined,
        existingAppStoreProductId: p.app_store_product_id ?? undefined,
      })
      const { data: after } = await db.from("tenant_products").select("sync_state").eq("id", id).single()
      const v = (after as { sync_state?: Record<string, { status?: string }> } | null)?.sync_state?.[provider]
      const st = v?.status ?? "unknown"
      if (st === "synced" || st === "ok") out.synced++
      else if (st === "skipped") out.skipped++
      else { out.failed++; out.errors.push(`${sku}: ${st}`) }
    } catch (e) {
      out.failed++
      out.errors.push(`${sku}: ${e instanceof Error ? e.message : String(e)}`)
    }
  }
  return out
}
