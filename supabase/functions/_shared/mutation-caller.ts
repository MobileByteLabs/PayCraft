// supabase/functions/_shared/mutation-caller.ts
//
// WHO is changing or cancelling a subscription — the one door subscription-change and subscription-cancel share.
//
//   device  — ?apiKey=pk_… + { token }  : the member's own VERIFIED device (235). Anyone can register a device for
//             any email with the publishable key, so an unverified device (42501) → 403 identity_not_verified.
//   server  — Authorization: Bearer pcsk_… + { email, mode?, tenant_id? } : the app's backend (237). The key is
//             re-verified here (tenant_api_key_verify) and must carry `subscribers:write`; the subscription is found
//             by tenant + email (subscription_server_caller). A pcsk_ key is a server secret, never in a client.

// deno-lint-ignore no-explicit-any
type Rpc = { rpc: (fn: string, args: Record<string, unknown>) => PromiseLike<{ data: any; error: any }> };

export type Refusal = { error: string; status: number };
// deno-lint-ignore no-explicit-any
export type Caller = { tenantId: string; via: "device" | "server"; sub: Record<string, any> | null };
/** Called once the tenant is known and BEFORE the subscription lookup; returns a Response to stop (rate limited). */
export type Throttle = (tenantId: string, rateKey: string) => Promise<Response | null>;

export const SERVER_SCOPE = "subscribers:write";

/** How a failed `subscription_mutation_caller` answers (235). */
export function mutationCallerRefusal(err: { code?: string | null } | null | undefined): Refusal | null {
  if (!err) return null;
  if (err.code === "42501") return { error: "identity_not_verified", status: 403 };
  return { error: "invalid_token", status: 401 };
}

/** The bearer, when it is shaped like a PayCraft server key. */
export function serverKeyOf(req: Request): string | null {
  const m = /^Bearer\s+(pcsk_\S+)$/i.exec(req.headers.get("authorization") ?? "");
  return m ? m[1] : null;
}

/** A verified key row (tenant_api_key_verify) → the tenant it may act on, or why not. Mirrors dashboard requireApiKey. */
export function serverKeyTenant(
  row: { key_id?: string | null; tenant_id?: string | null; scopes?: string[] | null; account_scoped?: boolean | null; tenant_ids?: (string | null)[] | null } | null | undefined,
  requestedTenantId: string | null,
): { tenantId: string } | Refusal {
  if (!row?.key_id) return { error: "invalid_api_key", status: 401 };
  if (!(row.scopes ?? []).includes(SERVER_SCOPE)) return { error: "insufficient_scope", status: 403 };
  if (!row.account_scoped) {
    if (!row.tenant_id) return { error: "invalid_api_key", status: 401 };
    if (requestedTenantId && requestedTenantId !== row.tenant_id) return { error: "tenant_not_reachable", status: 403 };
    return { tenantId: row.tenant_id };
  }
  const reach = (row.tenant_ids ?? []).filter((t): t is string => !!t);
  if (!requestedTenantId) return { error: "tenant_required", status: 400 };
  if (!reach.includes(requestedTenantId)) return { error: "tenant_not_reachable", status: 403 };
  return { tenantId: requestedTenantId };
}

/** Body fields the server path needs, validated. */
export function serverTarget(body: { email?: unknown; mode?: unknown }): { email: string; mode: "live" | "test" } | Refusal {
  const email = typeof body.email === "string" ? body.email.trim().toLowerCase() : "";
  if (!email || email.length > 320 || !email.includes("@")) return { error: "email is required", status: 400 };
  const mode = body.mode === undefined || body.mode === null ? "live" : body.mode;
  if (mode !== "live" && mode !== "test") return { error: "mode must be live or test", status: 400 };
  return { email, mode };
}

/**
 * Resolve the caller and their live subscription. `body` is the parsed request body
 * ({ token } for a device, { email, mode?, tenant_id? } for a server key).
 */
export async function resolveMutationCaller(
  req: Request,
  db: Rpc,
  body: { token?: unknown; email?: unknown; mode?: unknown; tenant_id?: unknown },
  throttle: Throttle,
): Promise<Caller | Refusal | Response> {
  const key = serverKeyOf(req);
  if (key) {
    const target = serverTarget(body);
    if ("error" in target) return target;
    const { data, error } = await db.rpc("tenant_api_key_verify", { p_key: key });
    if (error) return { error: "verification_failed", status: 500 };
    const t = serverKeyTenant(Array.isArray(data) ? data[0] : data, typeof body.tenant_id === "string" ? body.tenant_id : null);
    if ("error" in t) return t;
    const stop = await throttle(t.tenantId, `key:${t.tenantId}`);
    if (stop) return stop;
    const { data: rows, error: cerr } = await db.rpc("subscription_server_caller", { p_tenant_id: t.tenantId, p_email: target.email, p_mode: target.mode });
    if (cerr) return { error: "lookup_failed", status: 500 };
    return { tenantId: t.tenantId, via: "server", sub: (rows as Record<string, unknown>[] | null)?.[0] ?? null };
  }

  const apiKey = new URL(req.url).searchParams.get("apiKey");
  if (!apiKey) return { error: "missing_apiKey", status: 400 };
  const token = typeof body.token === "string" ? body.token : "";
  if (!token) return { error: "token is required", status: 400 };
  const { data: tenantId } = await db.rpc("resolve_tenant", { p_api_key: apiKey });
  if (!tenantId) return { error: "invalid_apiKey", status: 401 };
  const stop = await throttle(tenantId as string, req.headers.get("x-forwarded-for")?.split(",")[0].trim() ?? "unknown");
  if (stop) return stop;
  const { data: rows, error } = await db.rpc("subscription_mutation_caller", { p_server_token: token, p_api_key: apiKey });
  const refused = mutationCallerRefusal(error);
  if (refused) return refused;
  return { tenantId: tenantId as string, via: "device", sub: (rows as Record<string, unknown>[] | null)?.[0] ?? null };
}
