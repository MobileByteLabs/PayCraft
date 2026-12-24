import { requireApiKey, requestedTenant, isFailure } from "@/lib/api-key-auth"
import { queryFailed, withSecurityHeaders } from "@/lib/api-security"
import { NextResponse } from "next/server"
import { checkPlayAppLive, checkAppStoreAppLive } from "@/lib/store-liveness"
import { derivePlatformStatus, type ProviderReadiness, type Liveness } from "@/lib/platform-status"
import type { ProductSyncRow } from "@/lib/sync-coverage"

export const dynamic = "force-dynamic"

/**
 * GET /api/v1/platform-status — machine-facing per-platform reach for the key's tenant.
 *
 * The API-key twin of /api/providers/platform-status, read by the paycraft_platform_status MCP tool
 * and /idea-paycraft. Answers "which platforms did we reach, and what does each un-reached one need?"
 * — so an onboarding drive reports "Android synced, iOS needs credentials" instead of halting on
 * "failed". Tenant comes from the key.
 */
export async function GET(req: Request) {
  const ctx = await requireApiKey(req, "readiness:read", requestedTenant(req))
  if (isFailure(ctx)) return ctx.failed

  const { data: readiness, error } = await ctx.admin.rpc("tenant_providers_mode_readiness", { p_tenant_id: ctx.tenantId })
  if (error) return queryFailed("v1/platform-status", error)

  const { data: prodRows, error: prodError } = await ctx.admin
    .from("tenant_products").select("id,sku,active,sync_status,sync_state").eq("tenant_id", ctx.tenantId)
  if (prodError) return queryFailed("v1/platform-status", prodError)

  // The app identifier per native store, from the non-secret store config (never decrypts a key).
  // Inlined (not a helper) so tenant scoping reads the key's ctx.tenantId literally — the invariant
  // api-key-auth.test.ts enforces on every /v1 route.
  const storeId = async (provider: "google_play" | "app_store"): Promise<string | null> => {
    const { data } = await ctx.admin
      .rpc("tenant_providers_store_status", { p_tenant_id: ctx.tenantId })
      .single<{ connected: boolean; config: Record<string, any> }>()
    if (!data?.connected) return null
    return (provider === "google_play" ? data.config?.package_name : data.config?.bundle_id) ?? null
  }
  const [pkg, bundle] = await Promise.all([storeId("google_play"), storeId("app_store")])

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

  return withSecurityHeaders(
    NextResponse.json({ tenant_id: ctx.tenantId, ...report }),
  )
}
