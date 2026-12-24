import { requireApiKey, requestedTenant, isFailure } from "@/lib/api-key-auth"
import { queryFailed, withSecurityHeaders } from "@/lib/api-security"
import { NextResponse } from "next/server"

export const dynamic = "force-dynamic"

/**
 * GET /v1/revenue?days=30 — revenue + lifecycle metrics for the key's tenant.
 *
 * The machine-facing twin of the Analytics page's revenue panel, backed by tenant_revenue_metrics
 * (migration 249): per-currency MRR snapshot, cohort trial conversion, refund rate, failed-renewal
 * recovery rate — all from real tables. What the paycraft_revenue MCP tool and /idea-paycraft read.
 */
export async function GET(req: Request) {
  const ctx = await requireApiKey(req, "subscribers:read", requestedTenant(req))
  if (isFailure(ctx)) return ctx.failed

  const raw = Number(new URL(req.url).searchParams.get("days"))
  const days = Number.isFinite(raw) && raw >= 1 && raw <= 365 ? Math.floor(raw) : 30
  const until = new Date()
  const since = new Date(until.getTime() - days * 24 * 60 * 60 * 1000)

  const { data, error } = await ctx.admin.rpc("tenant_revenue_metrics", {
    p_tenant_id: ctx.tenantId,
    p_since: since.toISOString(),
    p_until: until.toISOString(),
  })
  if (error) return queryFailed("v1/revenue", error)

  return withSecurityHeaders(
    NextResponse.json({ tenant_id: ctx.tenantId, days, ...(data as object) }),
  )
}
