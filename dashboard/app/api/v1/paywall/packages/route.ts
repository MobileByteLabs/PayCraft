import { NextResponse } from "next/server"
import { withApiKey } from "@/lib/api-v1-helpers"
import { queryFailed } from "@/lib/api-security"
import { auditApiAction } from "@/lib/api-key-auth"
import { addPackageCard, cardNote, type PaywallGap } from "@/lib/paywall-coverage"
export const dynamic = "force-dynamic"

/**
 * POST /v1/paywall/packages — put a product on the paywall.  Body: `{ sku, publish? }`.
 *
 * A new product is sellable the moment it syncs, and invisible until the paywall tree has a card for it.
 * This adds that card to the DRAFT (a copy of the last card, with the product's own name and note).
 * `publish: true` also publishes — but only when the draft held nothing else unpublished, so adding a
 * product can never ship someone's half-finished edit.
 */
export async function POST(req: Request) {
  return withApiKey(req, "paywall:write", async (ctx) => {
    const body = (await req.json().catch(() => ({}))) as { sku?: unknown; publish?: unknown }
    const sku = String(body.sku ?? "").trim()
    if (!sku) return NextResponse.json({ error: "sku_required" }, { status: 400 })

    const { data: gaps, error: gapError } = await ctx.admin.rpc("tenant_paywall_coverage", { p_tenant_id: ctx.tenantId })
    if (gapError) return queryFailed("v1/paywall/packages:coverage", gapError) as NextResponse
    const gap = ((gaps ?? []) as PaywallGap[]).find((g) => g.sku === sku)
    if (!gap) {
      return NextResponse.json({ ok: true, added: false, reason: "already on the published paywall, or not an active product" })
    }

    const [{ data: paywall }, { data: product }] = await Promise.all([
      ctx.admin.from("tenant_paywall").select("workflow, published_workflow").eq("tenant_id", ctx.tenantId).maybeSingle(),
      ctx.admin.from("tenant_products").select("type, interval, access_duration_hours").eq("id", gap.product_id).maybeSingle(),
    ])
    const draft = paywall?.workflow ?? paywall?.published_workflow
    if (!draft) return NextResponse.json({ ok: true, added: false, reason: "this app has no paywall tree; it lists every product already" })
    const clean = JSON.stringify(paywall?.workflow ?? null) === JSON.stringify(paywall?.published_workflow ?? null)

    const next = addPackageCard(draft, {
      role: gap.role_identifier,
      sku,
      name: gap.display_name || sku,
      note: cardNote(product ?? { type: null, interval: gap.interval }),
    })
    // Null here = the DRAFT already has the card (it is the published tree that lacks it), or has no cards to copy.
    if (next) {
      const { error } = await ctx.admin.rpc("tenant_paywall_workflow_upsert", { p_tenant: ctx.tenantId, p_workflow: next })
      if (error) return NextResponse.json({ error: "workflow_invalid", detail: error.message }, { status: 400 })
    }

    let published = false
    if (body.publish === true && (clean || !next)) {
      const { error } = await ctx.admin.rpc("tenant_paywall_publish", { p_tenant: ctx.tenantId })
      if (error) return NextResponse.json({ error: "publish_failed", detail: error.message }, { status: 400 })
      published = true
    }
    await auditApiAction(ctx, "paywall.package_added", `tenant_paywall:tenant_id=${ctx.tenantId}`, { sku, published })
    return NextResponse.json({
      ok: true,
      added: !!next,
      published,
      role: gap.role_identifier,
      ...(body.publish === true && !published
        ? { reason: "the draft has other unpublished changes; review it, then publish" }
        : {}),
    })
  })
}
