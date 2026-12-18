import { NextRequest, NextResponse } from "next/server"
import { createClient } from "@/lib/supabase-server"
import { requireTenant } from "@/lib/tenant"
import { RECOVERY_ERROR_TEXT, recoveryFunnel, type RecoveryRow, validateRecoveryConfig } from "@/lib/recovery"

export const dynamic = "force-dynamic"

/**
 * Web abandon recovery settings (paycraft-web-abandon-recovery, T9).
 *   GET → { config, coupons }  ·  PUT { enabled, couponId, fromName, fromEmail, senderVerified, checkoutUrl } → { config }
 * Reads are RLS-gated to tenant admins; the save goes through tenant_recovery_config_save (migration 246), which
 * re-checks admin + the rules server-side. We validate the shape here first so the form shows the same errors.
 */
export async function GET() {
  const { tenant } = await requireTenant()
  const supabase = createClient()
  const [{ data: config }, { data: coupons }, { data: ledger }] = await Promise.all([
    supabase.from("tenant_recovery_config").select("enabled,coupon_id,from_name,from_email,sender_verified,checkout_url").eq("tenant_id", tenant.id).maybeSingle(),
    supabase.from("tenant_coupons").select("id,code,percent_off").eq("tenant_id", tenant.id).eq("active", true),
    supabase.from("attempt_recoveries").select("state,revenue_cents").eq("tenant_id", tenant.id),
  ])
  return NextResponse.json({
    config: config ?? null,
    coupons: coupons ?? [],
    funnel: recoveryFunnel((ledger ?? []) as RecoveryRow[]),
  })
}

export async function PUT(req: NextRequest) {
  const { tenant } = await requireTenant()
  const b = await req.json().catch(() => ({}))
  const input = {
    enabled: !!b?.enabled,
    couponId: b?.couponId ?? null,
    fromName: b?.fromName ?? null,
    fromEmail: b?.fromEmail ?? null,
    senderVerified: !!b?.senderVerified,
    checkoutUrl: b?.checkoutUrl ?? null,
  }
  const problem = validateRecoveryConfig(input)
  if (problem) return NextResponse.json({ error: RECOVERY_ERROR_TEXT[problem] ?? problem, code: problem }, { status: 400 })

  const supabase = createClient()
  const { data, error } = await supabase.rpc("tenant_recovery_config_save", {
    p_tenant_id: tenant.id,
    p_enabled: input.enabled,
    p_coupon_id: input.couponId,
    p_from_name: input.fromName,
    p_from_email: input.fromEmail,
    p_sender_verified: input.senderVerified,
    p_checkout_url: input.checkoutUrl,
  })
  if (error) {
    const code = (error.message.match(/recovery_[a-z_]+/) ?? [])[0]
    return NextResponse.json({ error: code ? (RECOVERY_ERROR_TEXT[code] ?? code) : "Couldn't save recovery settings.", code }, { status: 400 })
  }
  return NextResponse.json({ config: data })
}
