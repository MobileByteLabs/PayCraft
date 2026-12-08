// Who may change or cancel a subscription (migrations 235 + 237): a VERIFIED device, or the app's server key with
// subscribers:write. The SQL side is proven by supabase/tests/235_* and 237_*; this pins the decisions and the HTTP
// answers, with the database faked (no request leaves the process).
// Run: deno test -A supabase/functions/__tests__/mutation-caller.test.ts
import { assert, assertEquals } from "https://deno.land/std@0.224.0/assert/mod.ts";
import { mutationCallerRefusal, resolveMutationCaller, serverKeyOf, serverKeyTenant, serverTarget } from "../_shared/mutation-caller.ts";

// ── 235: device path error mapping ─────────────────────────────────────────────────────────────
Deno.test("no error → no refusal", () => {
  assertEquals(mutationCallerRefusal(null), null);
  assertEquals(mutationCallerRefusal(undefined), null);
});
Deno.test("unverified device (42501) → 403 identity_not_verified", () => {
  assertEquals(mutationCallerRefusal({ code: "42501" }), { error: "identity_not_verified", status: 403 });
});
Deno.test("unknown key or token (28000) → 401 invalid_token", () => {
  assertEquals(mutationCallerRefusal({ code: "28000" }), { error: "invalid_token", status: 401 });
});
Deno.test("anything else still refuses (401), never falls through to the provider call", () => {
  assertEquals(mutationCallerRefusal({ code: "PGRST202" }), { error: "invalid_token", status: 401 });
  assertEquals(mutationCallerRefusal({}), { error: "invalid_token", status: 401 });
});

// ── 237: server key decisions ──────────────────────────────────────────────────────────────────
const T1 = "11111111-1111-1111-1111-111111111111", T2 = "22222222-2222-2222-2222-222222222222";
const appKey = (scopes: string[]) => ({ key_id: "k", tenant_id: T1, scopes, account_scoped: false, tenant_ids: [T1] });

Deno.test("serverKeyOf: only a pcsk_ bearer counts", () => {
  const r = (h?: string) => new Request("https://x/f", { headers: h ? { authorization: h } : {} });
  assertEquals(serverKeyOf(r("Bearer pcsk_abc")), "pcsk_abc");
  assertEquals(serverKeyOf(r("Bearer eyJhbGciOi")), null);
  assertEquals(serverKeyOf(r()), null);
});

Deno.test("serverKeyTenant: unknown key 401, missing scope 403, read-only key 403", () => {
  assertEquals(serverKeyTenant(null, null), { error: "invalid_api_key", status: 401 });
  assertEquals(serverKeyTenant(appKey(["subscribers:read"]), null), { error: "insufficient_scope", status: 403 });
});

Deno.test("serverKeyTenant: app key acts on its own tenant only", () => {
  assertEquals(serverKeyTenant(appKey(["subscribers:write"]), null), { tenantId: T1 });
  assertEquals(serverKeyTenant(appKey(["subscribers:write"]), T1), { tenantId: T1 });
  assertEquals(serverKeyTenant(appKey(["subscribers:write"]), T2), { error: "tenant_not_reachable", status: 403 });
});

Deno.test("serverKeyTenant: account key must name a reachable tenant", () => {
  const acct = { key_id: "k", tenant_id: null, scopes: ["subscribers:write"], account_scoped: true, tenant_ids: [T1] };
  assertEquals(serverKeyTenant(acct, null), { error: "tenant_required", status: 400 });
  assertEquals(serverKeyTenant(acct, T2), { error: "tenant_not_reachable", status: 403 });
  assertEquals(serverKeyTenant(acct, T1), { tenantId: T1 });
});

Deno.test("serverTarget: email required and normalised, mode live|test (default live)", () => {
  assertEquals(serverTarget({ email: " Buyer@X.test " }), { email: "buyer@x.test", mode: "live" });
  assertEquals(serverTarget({ email: "b@x.test", mode: "test" }), { email: "b@x.test", mode: "test" });
  assertEquals(serverTarget({}), { error: "email is required", status: 400 });
  assertEquals(serverTarget({ email: "b@x.test", mode: "prod" }), { error: "mode must be live or test", status: 400 });
});

// ── resolveMutationCaller end to end with a fake database ─────────────────────────────────────
function fakeDb(answers: Record<string, { data: unknown; error?: unknown }>) {
  const calls: { fn: string; args: Record<string, unknown> }[] = [];
  return {
    calls,
    rpc: (fn: string, args: Record<string, unknown>) => {
      calls.push({ fn, args });
      const a = answers[fn] ?? { data: null };
      return Promise.resolve({ data: a.data, error: a.error ?? null });
    },
  };
}
const noThrottle = () => Promise.resolve(null);
const SUB = { subscription_id: "s1", provider: "stripe", plan: "creator-monthly", mode: "test" };

Deno.test("server path: verified key + scope → subscription by tenant + email, throttled per tenant BEFORE the lookup", async () => {
  const db = fakeDb({ tenant_api_key_verify: { data: [appKey(["subscribers:read", "subscribers:write"])] }, subscription_server_caller: { data: [SUB] } });
  const order: string[] = [];
  const req = new Request("https://x/subscription-change", { method: "POST", headers: { authorization: "Bearer pcsk_live" } });
  const r = await resolveMutationCaller(req, { rpc: (f, a) => (order.push(f), db.rpc(f, a)) }, { email: "B@x.test", mode: "test" },
    (t, k) => (order.push(`throttle:${t}:${k}`), Promise.resolve(null)));
  assert(!(r instanceof Response) && !("error" in r));
  assertEquals(r, { tenantId: T1, via: "server", sub: SUB });
  assertEquals(order, ["tenant_api_key_verify", `throttle:${T1}:key:${T1}`, "subscription_server_caller"]);
  assertEquals(db.calls[1].args, { p_tenant_id: T1, p_email: "b@x.test", p_mode: "test" });
  assert(!db.calls.some((c) => c.fn === "subscription_mutation_caller"), "a server key never touches the device path");
});

Deno.test("server path: key without subscribers:write → 403 and no subscription lookup", async () => {
  const db = fakeDb({ tenant_api_key_verify: { data: [appKey(["subscribers:read"])] } });
  const req = new Request("https://x/f", { method: "POST", headers: { authorization: "Bearer pcsk_ro" } });
  assertEquals(await resolveMutationCaller(req, db, { email: "b@x.test" }, noThrottle), { error: "insufficient_scope", status: 403 });
  assertEquals(db.calls.map((c) => c.fn), ["tenant_api_key_verify"]);
});

Deno.test("server path: a rate-limit stop is returned as-is", async () => {
  const db = fakeDb({ tenant_api_key_verify: { data: [appKey(["subscribers:write"])] } });
  const stop = new Response("slow down", { status: 429 });
  const req = new Request("https://x/f", { method: "POST", headers: { authorization: "Bearer pcsk_x" } });
  assertEquals(await resolveMutationCaller(req, db, { email: "b@x.test" }, () => Promise.resolve(stop)), stop);
  assertEquals(db.calls.map((c) => c.fn), ["tenant_api_key_verify"]);
});

Deno.test("device path unchanged: unverified device → 403 identity_not_verified", async () => {
  const db = fakeDb({ resolve_tenant: { data: T1 }, subscription_mutation_caller: { data: null, error: { code: "42501" } } });
  const req = new Request("https://x/f?apiKey=pk_test_1", { method: "POST" });
  assertEquals(await resolveMutationCaller(req, db, { token: "srv_x" }, noThrottle), { error: "identity_not_verified", status: 403 });
});

Deno.test("device path: missing apiKey 400, missing token 400, unknown apiKey 401", async () => {
  const db = fakeDb({ resolve_tenant: { data: null } });
  assertEquals(await resolveMutationCaller(new Request("https://x/f"), db, { token: "t" }, noThrottle), { error: "missing_apiKey", status: 400 });
  assertEquals(await resolveMutationCaller(new Request("https://x/f?apiKey=k"), db, {}, noThrottle), { error: "token is required", status: 400 });
  assertEquals(await resolveMutationCaller(new Request("https://x/f?apiKey=k"), db, { token: "t" }, noThrottle), { error: "invalid_apiKey", status: 401 });
});
