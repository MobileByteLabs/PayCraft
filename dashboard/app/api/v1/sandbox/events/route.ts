import { withApiKey } from "@/lib/api-v1-helpers"
import { auditApiAction } from "@/lib/api-key-auth"
import { forwardSandboxEvent, sandboxResponse } from "@/lib/sandbox-forward"

export const dynamic = "force-dynamic"

/**
 * POST /v1/sandbox/events — fire a PayCraft sandbox event at a test subscriber (scope `subscribers:write`).
 * `{ action, email, sku?, outcome?, purchase_id?, percent? }` — the actions and answers are the
 * `sandbox-event` edge function's (supabase/functions/sandbox-event/index.ts), which re-verifies the key.
 * Test mode only, provider `sandbox`: no provider is called and no live subscriber changes.
 */
export async function POST(req: Request) {
  return withApiKey(req, "subscribers:write", async (ctx) => {
    const input = (await req.json().catch(() => null)) as Record<string, unknown> | null
    const out = await forwardSandboxEvent(input, ctx.tenantId, req.headers.get("authorization") ?? "")
    if (out.status < 300) await auditApiAction(ctx, `sandbox.${String(input?.action)}`, `subscriber:test:${String(input?.email ?? "").toLowerCase()}`)
    return sandboxResponse(out)
  })
}
