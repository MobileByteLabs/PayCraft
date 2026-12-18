import { NextResponse } from "next/server"
import { requireApiKey, requestedTenant, isFailure, auditApiAction } from "@/lib/api-key-auth"
import { queryFailed, withSecurityHeaders } from "@/lib/api-security"
import type { PaywallGap } from "@/lib/paywall-coverage"
import type { SecurityStatus } from "@/lib/identity-enforcement"
import { type ProductSyncRow, unsyncedSellable } from "@/lib/sync-coverage"

export const dynamic = "force-dynamic"

/**
 * GET /api/v1/readiness — per-provider, per-mode readiness for the key's tenant.
 *
 * The machine-facing twin of the Providers page's readiness panel. Answers the question a CI job
 * actually has: "can this app transact in test mode yet, and if not, what is missing?"
 *
 * No tenant parameter — the tenant comes from the key (see api-key-auth, rule 1).
 */
export async function GET(req: Request) {
  const ctx = await requireApiKey(req, "readiness:read", requestedTenant(req))
  if (isFailure(ctx)) return ctx.failed

  const { data, error } = await ctx.admin.rpc("tenant_providers_mode_readiness", {
    p_tenant_id: ctx.tenantId,
  })
  if (error) {
    return queryFailed("v1/readiness", error)
  }

  // Provider readiness answers "can we charge"; this answers "can a buyer even see it". A product synced to every
  // provider but absent from the PUBLISHED paywall tree (migration 234) is a gap readiness must name — every
  // provider row was green while Reels Downloader's weekly plan sold nothing (2026-12-04).
  const { data: gapRows, error: gapError } = await ctx.admin.rpc("tenant_paywall_coverage", {
    p_tenant_id: ctx.tenantId,
  })
  if (gapError) {
    return queryFailed("v1/readiness", gapError)
  }
  const paywallGaps = (gapRows ?? []) as PaywallGap[]

  // Sync-status gate (slice 3): an active product not synced to a connected provider is sellable-but-dead on
  // that lane — the reels Android class. Readiness names it so CI / the dashboard can block before a buyer hits it.
  const { data: prodRows, error: prodError } = await ctx.admin
    .from("tenant_products")
    .select("id,sku,active,sync_status,sync_state")
    .eq("tenant_id", ctx.tenantId)
  if (prodError) {
    return queryFailed("v1/readiness", prodError)
  }
  const syncGaps = unsyncedSellable((prodRows ?? []) as ProductSyncRow[])

  // Identity enforcement (paycraft-device-identity-hardening AC-11): a CI job or agent asking "is this app safe
  // to enforce" needs the mode and how much traffic enforcing would refuse, without a second scope.
  const { data: sec, error: secError } = await ctx.admin.rpc("tenant_identity_enforcement_status", {
    p_tenant_id: ctx.tenantId,
  })
  if (secError) {
    return queryFailed("v1/readiness", secError)
  }
  const security = sec as SecurityStatus

  // The full row is returned to the caller; this type names every field so the API contract is
  // readable here rather than only in the migration. `manual_steps` and `console_url` matter most
  // for a machine caller: Play and App Store test mode has NO API to call, so an automated
  // onboarding flow can do nothing but print these steps to whoever is running it.
  const rows = (data ?? []) as Array<{
    provider: string
    auth_kind: string
    is_active: boolean
    live_ready: boolean
    test_ready: boolean
    live_detail: string
    test_detail: string
    test_mechanism: string
    human_action: string | null
    manual_steps: string[] | null
    console_url: string | null
  }>

  return withSecurityHeaders(
    NextResponse.json({
    tenant_id: ctx.tenantId,
    providers: rows,
    // Active products the published paywall cannot render — each with the package role a card would need.
    paywall_gaps: paywallGaps,
    // Active products not synced to a connected provider (dead lane) — each with the providers still unsynced.
    unsynced_products: syncGaps,
    // off | warn | enforce, and the requests enforcing would have refused in the last 7 days (GET /v1/security has
    // the per-surface breakdown and installs by SDK version).
    identity_enforcement: {
      mode: security.mode,
      effective_mode: security.effective_mode,
      enforce_after: security.enforce_after,
      would_refuse_7d: security.would_refuse_7d,
    },
    summary: {
      total: rows.length,
      // Surfaced so a caller can branch on "is there anything a human must do?" without
      // re-deriving it from every row.
      needs_manual_action: rows.filter((r) => (r.manual_steps?.length ?? 0) > 0).length,
      live_ready: rows.filter((r) => r.live_ready).length,
      test_ready: rows.filter((r) => r.test_ready).length,
      paywall_gaps: paywallGaps.length,
      unsynced_products: syncGaps.length,
    },
    }),
  )
}
