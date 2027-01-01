import { NextResponse } from "next/server"
import { createClient } from "@/lib/supabase-server"
import { requireTenant } from "@/lib/tenant"
import type { PaywallGap } from "@/lib/paywall-coverage"
import { type ProductSyncRow, unsyncedSellable } from "@/lib/sync-coverage"

export const dynamic = "force-dynamic"

/**
 * GET /api/go-live — the concrete steps left before the ACTIVE app can take a payment.
 *
 * M10: after onboarding, a tenant landed on a zero-metrics Overview with "in setup" as inert text and
 * no guidance. The signals for "can this app transact" already exist in three places
 * (tenant_providers_mode_readiness, tenant_products, tenant_paywall_coverage) — this aggregates them
 * for the session's active app into an ordered checklist the dashboard renders, so the dead end becomes
 * a guided path. Reuses the SAME readiness + coverage sources CI and the Providers/Paywall pages use,
 * so the checklist can't disagree with them.
 */
export async function GET() {
  const { tenant } = await requireTenant()
  const supabase = createClient()

  const [readiness, productsRes, coverage] = await Promise.all([
    supabase.rpc("tenant_providers_mode_readiness", { p_tenant_id: tenant.id }),
    supabase.from("tenant_products").select("id, sku, active, sync_status, sync_state").eq("tenant_id", tenant.id),
    supabase.rpc("tenant_paywall_coverage", { p_tenant_id: tenant.id }),
  ])

  const providers = (readiness.data ?? []) as { is_active: boolean; live_ready: boolean; test_ready: boolean }[]
  const providerConnected = providers.some((p) => p.is_active && (p.live_ready || p.test_ready))
  const providerLive = providers.some((p) => p.is_active && p.live_ready)

  const products = (productsRes.data ?? []) as ProductSyncRow[]
  const activeProducts = products.filter((p) => p.active)
  const hasProduct = activeProducts.length > 0

  const paywallGaps = (coverage.data ?? []) as PaywallGap[]
  const syncGaps = unsyncedSellable(products)

  // Steps are ordered; a later step only counts "done" once the one it depends on is (you can't
  // publish a product you haven't created). detail is shown when the step is NOT done.
  const steps = [
    {
      key: "provider",
      label: "Connect a payment provider",
      done: providerConnected,
      href: "/providers",
      detail: providerConnected
        ? providerLive ? null : "Test mode only — add live credentials to charge real customers."
        : "No active provider yet — connect Stripe, Razorpay, or a store.",
    },
    {
      key: "product",
      label: "Create a product",
      done: hasProduct,
      href: "/products",
      detail: hasProduct ? null : "Add at least one plan to sell.",
    },
    {
      key: "paywall",
      label: "Publish it on your paywall",
      done: hasProduct && paywallGaps.length === 0,
      href: "/paywall",
      detail: !hasProduct ? "Create a product first." : paywallGaps.length ? `${paywallGaps.length} product(s) not on the published paywall.` : null,
    },
    {
      key: "sync",
      label: "Sync your products to the provider",
      done: hasProduct && syncGaps.length === 0,
      href: "/providers",
      detail: !hasProduct ? "Create a product first." : syncGaps.length ? `${syncGaps.length} product(s) not yet synced.` : null,
    },
  ]

  return NextResponse.json({
    app_name: tenant.name ?? null,
    live: steps.every((s) => s.done),
    provider_live: providerLive,
    steps,
  })
}
