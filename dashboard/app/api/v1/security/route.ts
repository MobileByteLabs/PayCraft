import { NextResponse } from "next/server"
import { withApiKey } from "@/lib/api-v1-helpers"
import { auditApiAction } from "@/lib/api-key-auth"
import { queryFailed } from "@/lib/api-security"
import { confirmProblem, draftFrom, saveErrorCode, validateEnforcement, type SecurityStatus } from "@/lib/identity-enforcement"

export const dynamic = "force-dynamic"

/**
 * /v1/security — identity enforcement over the Management API (paycraft-device-identity-hardening AC-10).
 * GET (security:read)  → SecurityStatus (242's tenant_identity_enforcement_status)
 * PUT (security:write) { mode, enforce_after?, confirm_would_refuse? } → SecurityStatus after the save
 * Same rules as Settings ▸ Security: 239's save RPC (service_role branch), 409 confirm_would_refuse until the
 * caller echoes the 7-day would-refuse count it read.
 */
export async function GET(req: Request) {
  return withApiKey(req, "security:read", async (ctx) => {
    const { data, error } = await ctx.admin.rpc("tenant_identity_enforcement_status", { p_tenant_id: ctx.tenantId })
    if (error) return queryFailed("v1/security", error) as NextResponse
    return NextResponse.json(data)
  })
}

export async function PUT(req: Request) {
  return withApiKey(req, "security:write", async (ctx) => {
    const body = (await req.json().catch(() => null)) as Record<string, unknown> | null
    const draft = draftFrom(body)
    const bad = validateEnforcement(draft)
    if (bad) return NextResponse.json({ error: bad }, { status: 400 })

    const before = await ctx.admin.rpc("tenant_identity_enforcement_status", { p_tenant_id: ctx.tenantId })
    if (before.error) return queryFailed("v1/security", before.error) as NextResponse
    const prev = before.data as SecurityStatus
    const unconfirmed = confirmProblem(draft, prev.would_refuse_7d, body?.confirm_would_refuse)
    if (unconfirmed) return NextResponse.json({ error: unconfirmed, would_refuse_7d: prev.would_refuse_7d }, { status: 409 })

    const { error } = await ctx.admin.rpc("tenant_identity_enforcement_save", {
      p_tenant_id: ctx.tenantId,
      p_mode: draft.mode,
      p_enforce_after: draft.enforce_after,
    })
    if (error) {
      const code = saveErrorCode(error.message)
      if (code) return NextResponse.json({ error: code }, { status: 400 })
      return queryFailed("v1/security", error) as NextResponse
    }
    await auditApiAction(ctx, "security.identity_enforcement", `tenants:id=${ctx.tenantId}`, {
      ...draft,
      before: { mode: prev.mode, enforce_after: prev.enforce_after },
      would_refuse_7d: prev.would_refuse_7d,
    })
    const after = await ctx.admin.rpc("tenant_identity_enforcement_status", { p_tenant_id: ctx.tenantId })
    if (after.error) return queryFailed("v1/security", after.error) as NextResponse
    return NextResponse.json(after.data)
  })
}
