import { NextResponse } from "next/server"
import { withApiKey } from "@/lib/api-v1-helpers"
import { auditApiAction } from "@/lib/api-key-auth"
import { razorpayRest } from "@/lib/razorpay-rest"
import { ensureRazorpayWebhook, type EnsureResult } from "@/lib/razorpay-webhook"
export const dynamic = "force-dynamic"

/**
 * POST /v1/providers/razorpay/webhook — make Razorpay send PayCraft every event it acts on, in BOTH modes.
 *
 * Registration used to run only when keys were saved, and never touched a webhook that already existed. So an
 * account registered before `payment.captured` joined the list kept a webhook without it: a one-time purchase
 * charged the buyer and PayCraft never heard (Marketing Desk, test mode, 2026-12-25). This re-checks with the
 * stored credentials and REPAIRS a webhook that is inactive or missing events. Returns the result per mode;
 * no credential is ever returned.
 */
export async function POST(req: Request) {
  return withApiKey(req, "providers:write", async (ctx) => {
    const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL!
    const out: Record<string, EnsureResult | { status: "not_configured" }> = {}
    for (const mode of ["test", "live"] as const) {
      const { data } = await ctx.admin
        .rpc("tenant_providers_decrypt_for_webhook", { p_tenant_id: ctx.tenantId, p_provider: "razorpay", p_mode: mode })
        .maybeSingle<{ secret_key: string | null; webhook_secret: string | null; key_id: string | null }>()
      if (!data?.key_id || !data.secret_key || !data.webhook_secret) {
        out[mode] = { status: "not_configured" }
        continue
      }
      out[mode] = await ensureRazorpayWebhook(razorpayRest(data.key_id, data.secret_key), {
        supabaseUrl,
        secret: data.webhook_secret,
        tenantId: ctx.tenantId,
        repair: true,
      })
    }
    await auditApiAction(ctx, "provider.razorpay_webhook_ensured", `tenant_providers:tenant_id=${ctx.tenantId}`, {
      test: out.test.status,
      live: out.live.status,
    })
    return NextResponse.json({ ok: true, tenant_id: ctx.tenantId, webhooks: out })
  })
}
