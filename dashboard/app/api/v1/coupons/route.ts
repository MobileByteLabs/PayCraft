import { NextResponse } from "next/server"
import { listResource, withApiKey } from "@/lib/api-v1-helpers"
import { queryFailed } from "@/lib/api-security"
import { auditApiAction } from "@/lib/api-key-auth"
export const dynamic = "force-dynamic"

/** GET /v1/coupons — discount codes and their per-provider counterparts. */
export async function GET(req: Request) {
  return listResource(req, "coupons:read", {
    table: "tenant_coupons",
    columns:
      "id, code, name, percent_off, duration, duration_in_months, max_redemptions, redeem_by, " +
      "applies_to_product_ids, times_redeemed, active, stripe_coupon_id, razorpay_offer_id, " +
      "googleplay_offer_ids, appstore_offer_ids, created_at",
    orderBy: { column: "created_at", ascending: false },
    filters: (q) => ({ code: q.get("code") }),
  })
}

/**
 * POST /v1/coupons — create a code, or update the one with the same `code`.  Scope `products:write`.
 * Body: `{ code, percent_off (1–100), skus?: string[], max_redemptions?, redeem_by?, duration?, duration_in_months?, name?, active? }`.
 *
 * `skus` limits the code to those products (omitted or empty = every product). A 100% code is granted by
 * PayCraft at checkout with no payment, once per buyer. Buyers enter the code at checkout
 * (`checkout-initiate` body `coupon_code`).
 */
export async function POST(req: Request) {
  return withApiKey(req, "products:write", async (ctx) => {
    const b = (await req.json().catch(() => null)) as Record<string, unknown> | null
    const code = String(b?.code ?? "").trim().toUpperCase()
    const pct = Number(b?.percent_off)
    if (!/^[A-Z0-9_-]{3,40}$/.test(code)) return NextResponse.json({ error: "code_invalid", message: "code: 3–40 letters, digits, - or _" }, { status: 400 })
    if (!Number.isInteger(pct) || pct < 1 || pct > 100) return NextResponse.json({ error: "percent_off_invalid" }, { status: 400 })
    const duration = b?.duration == null ? "once" : String(b.duration)
    if (!["once", "repeating", "forever"].includes(duration)) return NextResponse.json({ error: "duration_invalid" }, { status: 400 })
    const months = b?.duration_in_months == null ? null : Number(b.duration_in_months)
    if (duration === "repeating" && !(Number.isInteger(months) && months! >= 1)) return NextResponse.json({ error: "duration_in_months_required" }, { status: 400 })
    const max = b?.max_redemptions == null ? null : Number(b.max_redemptions)
    if (max !== null && !(Number.isInteger(max) && max >= 1)) return NextResponse.json({ error: "max_redemptions_invalid" }, { status: 400 })
    const by = b?.redeem_by == null ? null : new Date(String(b.redeem_by))
    if (by && Number.isNaN(by.getTime())) return NextResponse.json({ error: "redeem_by_invalid" }, { status: 400 })

    const skus = Array.isArray(b?.skus) ? (b!.skus as unknown[]).map(String) : []
    let productIds: string[] = []
    if (skus.length) {
      const { data, error } = await ctx.admin.from("tenant_products").select("id, sku").eq("tenant_id", ctx.tenantId).in("sku", skus)
      if (error) return queryFailed("v1/coupons:skus", error) as NextResponse
      const found = (data ?? []) as Array<{ id: string; sku: string }>
      const missing = skus.filter((s) => !found.some((p) => p.sku === s))
      if (missing.length) return NextResponse.json({ error: "sku_unknown", skus: missing }, { status: 400 })
      productIds = found.map((p) => p.id)
    }

    const row = {
      tenant_id: ctx.tenantId, code, name: b?.name == null ? null : String(b.name).slice(0, 80), percent_off: pct,
      duration, duration_in_months: duration === "repeating" ? months : null, max_redemptions: max,
      redeem_by: by ? by.toISOString() : null, applies_to_product_ids: productIds, active: b?.active !== false,
      updated_at: new Date().toISOString(),
    }
    const { data, error } = await ctx.admin.from("tenant_coupons").upsert(row, { onConflict: "tenant_id,code" })
      .select("id, code, name, percent_off, duration, duration_in_months, max_redemptions, redeem_by, applies_to_product_ids, times_redeemed, active")
      .single()
    if (error) return queryFailed("v1/coupons:upsert", error) as NextResponse
    await auditApiAction(ctx, "coupon.saved", `tenant_coupons:id=${(data as { id: string }).id}`, { ...row, skus })
    return NextResponse.json({ coupon: data, skus })
  })
}
