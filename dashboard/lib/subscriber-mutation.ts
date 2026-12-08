import { NextResponse } from "next/server"
import { auditApiAction, type ApiKeyContext } from "@/lib/api-key-auth"

/**
 * POST /v1/subscribers/change-plan and /v1/subscribers/cancel (migration 237) — the app's SERVER changes or
 * cancels a subscriber's plan, identified by email. Needs the `subscribers:write` scope.
 *
 * The provider work (Stripe proration, Razorpay cycle-end swap, cancel at period end) lives in ONE place, the
 * subscription-change / subscription-cancel edge functions, which the SDK's device path also uses. The route
 * authenticates the key, then forwards with the SAME bearer: the function re-verifies key + scope itself
 * (`tenant_api_key_verify`), so it trusts nothing this Worker says. The tenant it acts on is the one resolved
 * by the route's `withApiKey(req, "subscribers:write", …)` and passed in as `tenantId` (an account key's
 * `?tenant_id=` already checked against its reach).
 *
 * Why a server door at all: 235 lets a DEVICE change or cancel only once it has verified its identity. An app
 * without verified sign-in authenticates its users on its own backend; its pcsk_ key (a server secret, never in a
 * client) vouches for the user.
 */
export async function forwardSubscriberMutation(
  req: Request,
  ctx: ApiKeyContext,
  tenantId: string,
  fn: "subscription-change" | "subscription-cancel",
): Promise<NextResponse> {
  const body = (await req.json().catch(() => null)) as { email?: unknown; plan?: unknown; mode?: unknown } | null
  const email = typeof body?.email === "string" ? body.email.trim() : ""
  if (!email) return NextResponse.json({ error: "invalid_email" }, { status: 400 })
  if (fn === "subscription-change" && (typeof body?.plan !== "string" || !body.plan.trim())) {
    return NextResponse.json({ error: "invalid_plan" }, { status: 400 })
  }
  const mode = body?.mode ?? "live"
  if (mode !== "live" && mode !== "test") return NextResponse.json({ error: "invalid_mode" }, { status: 400 })

  const base = (process.env.NEXT_PUBLIC_SUPABASE_URL ?? "").replace(/\/+$/, "")
  const forwarded = {
    email,
    mode,
    tenant_id: tenantId,
    ...(fn === "subscription-change" ? { plan: (body!.plan as string).trim() } : {}),
  }
  let res: Response
  try {
    res = await fetch(`${base}/functions/v1/${fn}`, {
      method: "POST",
      headers: { authorization: req.headers.get("authorization") ?? "", "content-type": "application/json" },
      body: JSON.stringify(forwarded),
      signal: AbortSignal.timeout(30_000),
    })
  } catch {
    return NextResponse.json({ error: "upstream_unreachable" }, { status: 502 })
  }
  const out = (await res.json().catch(() => ({ error: "upstream_bad_response" }))) as Record<string, unknown>
  if (res.ok) {
    await auditApiAction(
      ctx,
      fn === "subscription-change" ? "subscriber.change_plan" : "subscriber.cancel",
      `subscriber:${mode}:${email.toLowerCase()}${fn === "subscription-change" ? `→${forwarded.plan}` : ""}`,
    )
  }
  return NextResponse.json(out, { status: res.status })
}
