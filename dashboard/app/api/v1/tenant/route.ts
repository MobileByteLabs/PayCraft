import { NextResponse } from "next/server"
import { withApiKey } from "@/lib/api-v1-helpers"
import { queryFailed } from "@/lib/api-security"
import { auditApiAction } from "@/lib/api-key-auth"
export const dynamic = "force-dynamic"

/**
 * GET /v1/tenant — who this key belongs to, and the plan limits it operates under.
 *
 * The column list is explicit and short ON PURPOSE. `tenants` also holds `api_key_live`,
 * `api_key_test`, `webhook_secret_live` and `webhook_secret_test`; a `select("*")` here would
 * publish every one of them through an endpoint whose whole job is to be safe to call.
 */
export async function GET(req: Request) {
  return withApiKey(req, "tenant:read", async (ctx) => {
    const { data, error } = await ctx.admin
      .from("tenants")
      .select(
        "id, name, site_url, plan, status, subscriber_limit, owner_email, country_code, app_identifier, " +
          "billing_period_end, config_cache_ttl_seconds, created_at",
      )
      .eq("id", ctx.tenantId)
      .single()

    if (error) return queryFailed("v1/tenant", error) as NextResponse

    return NextResponse.json({
      ...(data as unknown as Record<string, unknown>),
      // Echoing the key back makes a credential self-describing: a caller can ask what it is
      // allowed to do without a separate endpoint, and a log line shows which key acted.
      key: { id: ctx.keyId, scopes: ctx.scopes },
    })
  })
}

/**
 * PATCH /v1/tenant — set the app's own website.  Body: `{ site_url: "https://…" | null }`.
 *
 * The one tenant field a key may change: after a hosted checkout the buyer is returned to this site by
 * itself (and a `return_url` on it is followed without asking). Scope `paywall:write`, since it decides what
 * a buyer sees after paying.
 */
export async function PATCH(req: Request) {
  return withApiKey(req, "paywall:write", async (ctx) => {
    const body = (await req.json().catch(() => null)) as { site_url?: unknown } | null
    if (!body || !("site_url" in body)) return NextResponse.json({ error: "site_url_required" }, { status: 400 })
    let site: string | null = null
    if (body.site_url !== null) {
      try {
        const u = new URL(String(body.site_url))
        if (u.protocol !== "https:") throw new Error("not https")
        site = u.origin + (u.pathname === "/" ? "" : u.pathname)
      } catch {
        return NextResponse.json({ error: "site_url_must_be_https_url" }, { status: 400 })
      }
    }
    const { error } = await ctx.admin.from("tenants").update({ site_url: site }).eq("id", ctx.tenantId)
    if (error) return queryFailed("v1/tenant:update", error) as NextResponse
    await auditApiAction(ctx, "tenant.site_url_set", `tenants:id=${ctx.tenantId}`, { site_url: site })
    return NextResponse.json({ ok: true, tenant_id: ctx.tenantId, site_url: site })
  })
}
