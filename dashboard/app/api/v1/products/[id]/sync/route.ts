import { after, NextResponse } from "next/server"
import { badProductId, withApiKey } from "@/lib/api-v1-helpers"
import { syncProductByIdWithin } from "@/lib/stripe-route-helper"
import { newRunId } from "@/lib/request-log"
export const dynamic = "force-dynamic"

/**
 * POST /v1/products/{id}/sync — push ONE product to its providers.
 *
 * The scoped counterpart to POST /v1/sync. No confirm_count here: that gate exists because the
 * bulk drain acts on a set the caller has not enumerated, whereas this names its single subject in
 * the URL. Optional `?provider=` narrows it further.
 */
export async function POST(req: Request, props: { params: Promise<{ id: string }> }) {
  const params = await props.params;
  return withApiKey(req, "products:sync", async (ctx) => {
    const bad = badProductId(params.id)
    if (bad) return bad
    const { data: owned } = await ctx.admin
      .from("tenant_products")
      .select("id")
      .eq("tenant_id", ctx.tenantId)
      .eq("id", params.id)
      .maybeSingle()
    if (!owned) return NextResponse.json({ error: "not_found" }, { status: 404 })

    const provider = new URL(req.url).searchParams.get("provider") ?? undefined
    const summary = await syncProductByIdWithin(ctx.admin as never, ctx.tenantId, params.id, { runId: newRunId(), onlyProvider: provider }, (w) => after(() => w))
    if (!summary) return NextResponse.json({ error: "not_found" }, { status: 404 })

    // 200 with per-provider verdicts, not a bare ok. A provider can fail while the call succeeds,
    // and collapsing that into a status code is how "synced: 3" came to mean three skips.
    // 202 when the sync outlived the answer budget and is still running.
    return NextResponse.json(summary, { status: summary.status === "syncing" ? 202 : 200 })
  })
}
