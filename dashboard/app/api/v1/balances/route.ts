import { NextResponse } from "next/server"
import { withApiKey } from "@/lib/api-v1-helpers"
import { queryFailed } from "@/lib/api-security"
export const dynamic = "force-dynamic"

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/

/**
 * GET /v1/balances?email=…[&mode=live|test][&sku=…] — a buyer's consumable balances, for the app's SERVER.
 *
 * `{ email, mode, balances: [{ sku, balance }] }`, one entry per currency the buyer has ever held (the
 * product's `grant_sku`, or its own sku when it has none). Strict by mode: `live` never includes a test
 * purchase. A balance can be NEGATIVE — a pack was refunded after its units were claimed — which is the
 * signal to claw them back on the app's side. Scope `balances:read`.
 */
export async function GET(req: Request) {
  return withApiKey(req, "balances:read", async (ctx) => {
    const q = new URL(req.url).searchParams
    const email = (q.get("email") ?? "").trim().toLowerCase()
    const mode = q.get("mode") ?? "live"
    if (!EMAIL.test(email)) return NextResponse.json({ error: "invalid_email" }, { status: 400 })
    if (mode !== "live" && mode !== "test") return NextResponse.json({ error: "invalid_mode" }, { status: 400 })
    const { data, error } = await ctx.admin.rpc("entitlement_balance_server_get", {
      p_tenant_id: ctx.tenantId,
      p_email: email,
      p_mode: mode,
    })
    if (error) return queryFailed("v1/balances", error) as NextResponse
    const sku = q.get("sku")
    const balances = ((data ?? []) as { sku: string; balance: number }[]).filter((b) => !sku || b.sku === sku)
    return NextResponse.json({ email, mode, balances })
  })
}
