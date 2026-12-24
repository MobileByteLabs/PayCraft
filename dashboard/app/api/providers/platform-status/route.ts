import { NextResponse } from "next/server"
import { createClient } from "@/lib/supabase-server"
import { requireTenant } from "@/lib/tenant"
import { checkPlayAppLive, checkAppStoreAppLive } from "@/lib/store-liveness"
import { derivePlatformStatus, type ProviderReadiness, type Liveness } from "@/lib/platform-status"
import type { ProductSyncRow } from "@/lib/sync-coverage"

export const dynamic = "force-dynamic"

/**
 * GET /api/providers/platform-status — per-platform reach for the bound tenant.
 *
 * The one surface behind "Android is live and synced; iOS is not registered — here is the flow". It
 * composes three existing facts (provider readiness, store-liveness, product sync) into one row per
 * platform, so the dashboard and /idea-paycraft report a missing platform identically and NEVER as
 * "sync failed". Reuses store-liveness (public probe, never decrypts a key) and the readiness RPC.
 */
async function identifier(
  supabase: ReturnType<typeof createClient>,
  tenantId: string,
  provider: "google_play" | "app_store",
): Promise<string | null> {
  const { data } = await supabase
    .rpc("tenant_providers_store_status", { p_tenant_id: tenantId, p_provider: provider })
    .single<{ connected: boolean; config: Record<string, any> }>()
  if (!data?.connected) return null
  return (provider === "google_play" ? data.config?.package_name : data.config?.bundle_id) ?? null
}

export async function GET() {
  const { tenant } = await requireTenant()
  const supabase = createClient()

  const { data: readiness, error } = await supabase.rpc("tenant_providers_mode_readiness", { p_tenant_id: tenant.id })
  if (error) return NextResponse.json({ error: error.message }, { status: 500 })

  const { data: prodRows, error: prodError } = await supabase
    .from("tenant_products").select("id,sku,active,sync_status,sync_state").eq("tenant_id", tenant.id)
  if (prodError) return NextResponse.json({ error: prodError.message }, { status: 500 })

  const [pkg, bundle] = await Promise.all([
    identifier(supabase, tenant.id, "google_play"),
    identifier(supabase, tenant.id, "app_store"),
  ])

  // Only probe a store we have an identifier for — a public probe with no id tells us nothing.
  const toLiveness = (l: Awaited<ReturnType<typeof checkPlayAppLive>> | null): Liveness | null =>
    l ? { status: l.status, message: l.message, url: l.url } : null
  const [playLive, appStoreLive] = await Promise.all([
    pkg ? checkPlayAppLive(pkg) : Promise.resolve(null),
    bundle ? checkAppStoreAppLive(bundle) : Promise.resolve(null),
  ])

  const report = derivePlatformStatus({
    providers: ((readiness ?? []) as ProviderReadiness[]).map((r) => ({
      provider: r.provider, is_active: r.is_active, live_ready: r.live_ready, test_ready: r.test_ready, human_action: r.human_action,
    })),
    liveness: { android: toLiveness(playLive), ios: toLiveness(appStoreLive) },
    products: (prodRows ?? []) as ProductSyncRow[],
    identifiers: { package_name: pkg, bundle_id: bundle },
  })

  return NextResponse.json({ tenant_id: tenant.id, ...report })
}
