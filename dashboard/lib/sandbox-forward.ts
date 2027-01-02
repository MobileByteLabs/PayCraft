import { NextResponse } from "next/server"

const FIELDS = ["action", "email", "sku", "outcome", "attempt_id", "purchase_id", "percent", "days"] as const

/**
 * Hand a sandbox event to the `sandbox-event` edge function for [tenantId] — the app the CALLER was resolved to
 * (an API key's app, or the signed-in member's), never one named in the request: only the listed fields are
 * taken from the body. [authorization] is what the function re-checks (the caller's pcsk_ bearer, or the
 * service role for the dashboard). Returns the function's own answer and status.
 */
export async function forwardSandboxEvent(
  input: Record<string, unknown> | null,
  tenantId: string,
  authorization: string,
): Promise<{ status: number; body: Record<string, unknown> }> {
  if (!input || typeof input.action !== "string") return { status: 400, body: { error: "invalid_action" } }
  const event: Record<string, unknown> = { tenant_id: tenantId }
  for (const f of FIELDS) if (input[f] !== undefined) event[f] = input[f]
  const base = (process.env.NEXT_PUBLIC_SUPABASE_URL ?? "").replace(/\/+$/, "")
  try {
    const res = await fetch(`${base}/functions/v1/sandbox-event`, {
      method: "POST",
      headers: { authorization, "content-type": "application/json" },
      body: JSON.stringify(event),
      signal: AbortSignal.timeout(30_000),
    })
    return { status: res.status, body: (await res.json().catch(() => ({ error: "upstream_bad_response" }))) as Record<string, unknown> }
  } catch {
    return { status: 502, body: { error: "upstream_unreachable" } }
  }
}

export const sandboxResponse = (r: { status: number; body: Record<string, unknown> }) => NextResponse.json(r.body, { status: r.status })
