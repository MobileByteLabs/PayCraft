import { NextRequest, NextResponse } from "next/server"
import { createClient } from "@/lib/supabase-server"
import { requireTenant } from "@/lib/tenant"
import { confirmProblem, draftFrom, saveErrorCode, validateEnforcement, type SecurityStatus } from "@/lib/identity-enforcement"

/**
 * Settings ▸ Security — tenants.identity_enforcement (migration 239).
 * GET → SecurityStatus (242's tenant_identity_enforcement_status; viewers read, can_edit=false)
 * PUT { mode, enforce_after, confirm_would_refuse? } → SecurityStatus after the save
 * The save is 239's admin-gated RPC (forbidden → 403). Enforcing over would-refuse traffic needs the 7-day count
 * echoed back (409 confirm_would_refuse — the /v1/sync confirm_count pattern).
 */
function rpcError(error: { code?: string; message: string }) {
  if (error.code === "42501") return NextResponse.json({ error: "forbidden" }, { status: 403 })
  const code = saveErrorCode(error.message)
  if (code) return NextResponse.json({ error: code }, { status: 400 })
  return NextResponse.json({ error: error.message }, { status: 500 })
}

const status = (supabase: ReturnType<typeof createClient>, tenantId: string) =>
  supabase.rpc("tenant_identity_enforcement_status", { p_tenant_id: tenantId })

export async function GET() {
  const { tenant } = await requireTenant()
  const { data, error } = await status(createClient(), tenant.id)
  if (error) return rpcError(error)
  return NextResponse.json(data)
}

export async function PUT(req: NextRequest) {
  const { tenant, userId } = await requireTenant()
  const body = (await req.json().catch(() => null)) as Record<string, unknown> | null
  const draft = draftFrom(body)
  const bad = validateEnforcement(draft)
  if (bad) return NextResponse.json({ error: bad }, { status: 400 })

  const supabase = createClient()
  const before = await status(supabase, tenant.id)
  if (before.error) return rpcError(before.error)
  const prev = before.data as SecurityStatus
  const unconfirmed = confirmProblem(draft, prev.would_refuse_7d, body?.confirm_would_refuse)
  if (unconfirmed) return NextResponse.json({ error: unconfirmed, would_refuse_7d: prev.would_refuse_7d }, { status: 409 })

  const { error } = await supabase.rpc("tenant_identity_enforcement_save", {
    p_tenant_id: tenant.id,
    p_mode: draft.mode,
    p_enforce_after: draft.enforce_after,
  })
  if (error) return rpcError(error)
  await supabase
    .rpc("audit_log_emit", {
      p_tenant_id: tenant.id,
      p_actor_user_id: userId,
      p_actor_type: "user",
      p_action: "security.identity_enforcement",
      p_resource: `tenants:id=${tenant.id}`,
      p_before: { mode: prev.mode, enforce_after: prev.enforce_after },
      p_after: { ...draft, would_refuse_7d: prev.would_refuse_7d },
    })
    .then(() => {}, () => {})
  const after = await status(supabase, tenant.id)
  if (after.error) return rpcError(after.error)
  return NextResponse.json(after.data)
}
