import { NextRequest } from "next/server"
import { requireTenant } from "@/lib/tenant"
import { forwardSandboxEvent, sandboxResponse } from "@/lib/sandbox-forward"

/**
 * POST /api/sandbox/events — the Sandbox screen fires an event at a test subscriber of the signed-in member's app.
 * The work is the `sandbox-event` edge function's; this route only proves who is asking and names the app.
 * Test mode only: no provider is called and no live subscriber changes.
 */
export async function POST(req: NextRequest) {
  const { tenant } = await requireTenant()
  const input = (await req.json().catch(() => null)) as Record<string, unknown> | null
  return sandboxResponse(await forwardSandboxEvent(input, tenant.id, `Bearer ${process.env.SUPABASE_SERVICE_ROLE_KEY}`))
}
