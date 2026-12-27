import { NextResponse } from "next/server"
import { withApiKey } from "@/lib/api-v1-helpers"
import { auditApiAction } from "@/lib/api-key-auth"
import { queryFailed } from "@/lib/api-security"
export const dynamic = "force-dynamic"

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/

/**
 * POST /v1/balances/claim — move a buyer's units out of PayCraft's ledger, exactly once per key.
 * Body: `{ email, sku, idempotency_key, quantity?, mode? }` (`quantity` omitted = everything available;
 * `mode` defaults to live).
 *
 * For an app that keeps its own credit ledger: claim after a purchase, add `claimed` to your ledger.
 *   200 { claimed: N, balance, duplicate: false }                        taken now
 *   200 { claimed: 0, balance, duplicate: true, previously_claimed: N }  this key already took N — add nothing
 *   200 { claimed: 0, balance, duplicate: false }                        nothing to claim
 *   409 { error: "insufficient_balance", balance }                       asked for more than there is
 * Server-to-server only (scope `balances:write`): a client that could claim could drain a buyer's units.
 */
export async function POST(req: Request) {
  return withApiKey(req, "balances:write", async (ctx) => {
    const body = (await req.json().catch(() => null)) as Record<string, unknown> | null
    const email = typeof body?.email === "string" ? body.email.trim().toLowerCase() : ""
    const sku = typeof body?.sku === "string" ? body.sku.trim() : ""
    const key = typeof body?.idempotency_key === "string" ? body.idempotency_key.trim() : ""
    const mode = body?.mode === undefined ? "live" : body.mode
    const quantity = body?.quantity === undefined || body.quantity === null ? null : body.quantity
    if (!EMAIL.test(email)) return NextResponse.json({ error: "invalid_email" }, { status: 400 })
    if (!sku) return NextResponse.json({ error: "sku_required" }, { status: 400 })
    if (!key || key.length > 200) return NextResponse.json({ error: "invalid_idempotency_key" }, { status: 400 })
    if (mode !== "live" && mode !== "test") return NextResponse.json({ error: "invalid_mode" }, { status: 400 })
    if (quantity !== null && (!Number.isInteger(quantity) || (quantity as number) < 1)) {
      return NextResponse.json({ error: "quantity_must_be_a_positive_integer" }, { status: 400 })
    }

    const { data, error } = await ctx.admin.rpc("entitlement_balance_server_claim", {
      p_tenant_id: ctx.tenantId,
      p_email: email,
      p_sku: sku,
      p_quantity: quantity,
      p_idempotency_key: key,
      p_mode: mode,
    })
    if (error) return queryFailed("v1/balances/claim", error) as NextResponse
    const r = (data ?? {}) as { claimed?: number; balance?: number; duplicate?: boolean; insufficient?: boolean; previously_claimed?: number }
    if (r.insufficient) return NextResponse.json({ error: "insufficient_balance", balance: r.balance ?? 0 }, { status: 409 })
    if ((r.claimed ?? 0) > 0) {
      await auditApiAction(ctx, "balance.claim", `balance:${sku}`, { claimed: r.claimed, mode, idempotency_key: key })
    }
    return NextResponse.json({
      claimed: r.claimed ?? 0,
      balance: r.balance ?? 0,
      duplicate: r.duplicate === true,
      ...(r.previously_claimed !== undefined ? { previously_claimed: r.previously_claimed } : {}),
    })
  })
}
