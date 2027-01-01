import type { createClient } from "@/lib/supabase-server"
import { loadProductSyncBody, runProductSync } from "@/lib/stripe-route-helper"

/**
 * The background product→provider reconciler ("Cloudflare works overtime", paycraft-provider-product-sync
 * slice 1). A scheduled pass (POST /api/cron/sync-reconcile) that finds products whose provider sync has not
 * fully landed and re-syncs them to every connected provider lane, so a product can never sit live-but-unsynced
 * (reels-downloader's dead Google Play lane was exactly this: products created, Play product never synced).
 *
 * It drives the SAME primitive the manual drain uses — `runProductSync` via `loadProductSyncBody` — NOT a second
 * copy of `runSyncDrain`'s orchestration. `runProductSync` is idempotent: it passes the existing provider ids,
 * skips a provider it can't use (recording a reason), and writes the terminal per-provider verdict + the rollup
 * `sync_status`. So a re-run of an already-synced product is a no-op, and "did it work?" is read straight back
 * from `sync_status`.
 *
 * "Unsynced" is the literal rollup `sync_status ∈ {pending, partial, failed}` (migration 078) — a cheap DB read,
 * no provider calls to FIND candidates (unlike the drift report, which the human-confirmed drain still owns for
 * the deeper classes: undecided prices, unpublished paywalls, missing credentials). A per-product cooldown stops
 * a permanently-failing product from being hammered every tick; `maxProducts` bounds each run.
 */

type DB = ReturnType<typeof createClient>

const UNSYNCED = ["pending", "partial", "failed"] as const

export interface ReconcileDeps {
  load: typeof loadProductSyncBody
  sync: typeof runProductSync
  now: () => number
}
const DEFAULT_DEPS: ReconcileDeps = { load: loadProductSyncBody, sync: runProductSync, now: Date.now }

export interface ReconcileResult {
  picked: number
  reconciled: number
  still_unsynced: number
  errors: string[]
}

/** Products whose rollup isn't `synced`, outside the retry cooldown, oldest-touched first. */
export async function productsNeedingSync(db: DB, maxProducts: number, cooldownMin: number, nowMs: number) {
  const cutoff = new Date(nowMs - cooldownMin * 60_000).toISOString()
  const { data, error } = await db
    .from("tenant_products")
    .select("id,tenant_id,sku,sync_status,synced_at,display_name")
    .in("sync_status", UNSYNCED as unknown as string[])
    .eq("active", true)
    .or(`synced_at.is.null,synced_at.lt.${cutoff}`)
    .order("updated_at", { ascending: true })
    .limit(maxProducts)
  if (error) throw new Error(`productsNeedingSync: ${error.message}`)
  return (data ?? []) as Array<{ id: string; tenant_id: string; sku: string; display_name: string | null }>
}

export async function reconcile(
  db: DB,
  opts: { runId: string; maxProducts?: number; cooldownMin?: number },
  deps: ReconcileDeps = DEFAULT_DEPS,
): Promise<ReconcileResult> {
  const max = opts.maxProducts ?? 50
  const cooldown = opts.cooldownMin ?? 30
  const rows = await productsNeedingSync(db, max, cooldown, deps.now())
  const out: ReconcileResult = { picked: rows.length, reconciled: 0, still_unsynced: 0, errors: [] }

  for (const r of rows) {
    try {
      const loaded = await deps.load(db, r.tenant_id, r.id)
      if (!loaded) {
        out.errors.push(`${r.sku}: product row vanished`)
        continue
      }
      const p = loaded.product
      await deps.sync(db, {
        tenantId: r.tenant_id,
        productId: r.id,
        body: loaded.body,
        productName: p.display_name ?? p.sku,
        runId: opts.runId,
        existingStripeProductId: p.stripe_product_id ?? undefined,
        existingPrices: p.stripe_price_id_by_currency ?? undefined,
        existingStripeProductIdTest: p.stripe_product_id_test ?? undefined,
        existingPricesTest: p.stripe_price_id_by_currency_test ?? undefined,
        existingRazorpayPlanIds: p.razorpay_plan_id_by_currency ?? undefined,
        existingRazorpayPlanIdsTest: p.razorpay_plan_id_by_currency_test ?? undefined,
        existingPlayProductId: p.play_product_id ?? undefined,
        existingAppStoreProductId: p.app_store_product_id ?? undefined,
      })
      // Truth comes from what runProductSync recorded, never from "the call didn't throw".
      const { data: after } = await db.from("tenant_products").select("sync_status").eq("id", r.id).single()
      if ((after as { sync_status?: string } | null)?.sync_status === "synced") out.reconciled++
      else out.still_unsynced++
    } catch (e) {
      out.errors.push(`${r.sku}: ${e instanceof Error ? e.message : String(e)}`)
    }
  }
  return out
}
