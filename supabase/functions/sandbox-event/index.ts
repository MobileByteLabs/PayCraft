// supabase/functions/sandbox-event/index.ts
//
// The PayCraft sandbox's event door: a paid or declined TEST checkout, and the things that later happen to a
// subscriber (renewal, trial end, failed payment, cancel, expiry, refund, dispute) fired on demand instead of
// waited for. Every event is mode `test`, provider `sandbox`, and goes through the same handlers a provider's
// webhook uses — so the app sees what it would see in production. No provider is called; no live row changes.
//
// POST /functions/v1/sandbox-event?apiKey=pk_…            the app's publishable key (the sandbox pay page, a test build)
// POST /functions/v1/sandbox-event  Authorization: Bearer pcsk_…   { tenant_id? }   the app's server key (subscribers:write)
// POST /functions/v1/sandbox-event  Authorization: Bearer <service role>  { tenant_id }   PayCraft's dashboard, for a signed-in member
//   { action, email, sku?, outcome?, attempt_id?, purchase_id?, percent?, days? }
//     purchase        sku, outcome: "paid" (default) | "failed", attempt_id?   → { status, purchase_id, … }
//     renew | trial_end | payment_failed | cancel | expire                     → { status, current_period_end, … }
//     advance         days (1–3660): the movable clock — the subscriber's dates move back by that long and
//                     whatever came due on the way happens in order           → { events, status, current_period_end }
//     refund          purchase_id? (a pack's), percent? (1–100, default 100)   → { units_taken, alerted }
//     dispute | dispute_won   purchase_id                                       → { units_moved, alerted }
//     reset           (no email; server key or dashboard only) removes every sandbox row of the app → { removed }
//   4xx { error }
//
// The publishable key is enough on purpose: it is what a test build holds, and a sandbox grant is only ever
// read in test mode. Same exposure as a provider's public test card.
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.106.1";
import { RateLimitError, rateLimitResponse, requireRateLimit } from "../_shared/rate-limit.ts";
import { knob } from "../_shared/rconfig.ts"
import { preflight, withCors } from "../_shared/cors.ts";
import { serverKeyOf, serverKeyTenant } from "../_shared/mutation-caller.ts";
import { handleSubscriptionEvent } from "../_shared/subscription-handler.ts";
import { handleConsumableDispute, handleConsumablePurchase, handleConsumableRefund } from "../_shared/consumable-handler.ts";
import { attemptBestEffort, closeAsFailed, closeAsGranted, normaliseAttemptId, openAttempt } from "../_shared/payment-attempts.ts";
import { deliverAlert } from "../_shared/alert-channels.ts";
import { chargebackAlertDraft, refundAlertDraft } from "../_shared/refund.ts";
import { clockSteps, LIFECYCLE_ACTIONS, type LifecycleAction, lifecycleFields, purchaseFields, SANDBOX, SANDBOX_ACTIONS, type SandboxAction } from "../_shared/sandbox.ts";

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

export async function handleSandboxEvent(req: Request): Promise<Response> {
  const pre = preflight(req);
  if (pre) return pre;
  try {
    return withCors(await inner(req));
  } catch (e) {
    console.error("[sandbox-event] unhandled", e);
    return withCors(json({ error: "internal_error", detail: (e as Error)?.message ?? null }, 500));
  }
}

async function inner(req: Request): Promise<Response> {
  if (req.method !== "POST") return json({ error: "method_not_allowed" }, 405);
  const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
  const supabase = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);

  // Who: the app's server key, or its publishable key.
  let tenantId: string;
  let rateKey: string;
  let publishable = false;
  const serverKey = serverKeyOf(req);
  const bearer = /^Bearer\s+(\S+)$/i.exec(req.headers.get("authorization") ?? "")?.[1] ?? "";
  // Proven by use, not by comparing strings: the dashboard may hold a newer-format service key than this
  // function's env. `tenant_api_key_verify` is executable by the service role only (migration 263).
  const trusted = !!bearer && !serverKey && !new URL(req.url).searchParams.get("apiKey") &&
    !(await createClient(Deno.env.get("SUPABASE_URL")!, bearer, { auth: { persistSession: false } })
      .rpc("tenant_api_key_verify", { p_key: "pcsk_probe" })).error;
  if (trusted) {
    // PayCraft's own dashboard, which has already checked the signed-in member belongs to this app.
    if (typeof body.tenant_id !== "string" || !/^[0-9a-f-]{36}$/i.test(body.tenant_id)) return json({ error: "tenant_required" }, 400);
    tenantId = body.tenant_id;
    rateKey = `dashboard:${tenantId}`;
  } else if (serverKey) {
    const { data, error } = await supabase.rpc("tenant_api_key_verify", { p_key: serverKey });
    if (error) return json({ error: "verification_failed" }, 500);
    const t = serverKeyTenant(Array.isArray(data) ? data[0] : data, typeof body.tenant_id === "string" ? body.tenant_id : null);
    if ("error" in t) return json({ error: t.error }, t.status);
    tenantId = t.tenantId;
    rateKey = `key:${tenantId}`;
  } else {
    const apiKey = new URL(req.url).searchParams.get("apiKey") ?? "";
    if (!apiKey) return json({ error: "missing_apiKey" }, 400);
    const { data } = await supabase.rpc("resolve_tenant", { p_api_key: apiKey });
    if (!data) return json({ error: "invalid_apiKey" }, 401);
    tenantId = data as string;
    publishable = true;
    rateKey = req.headers.get("x-forwarded-for")?.split(",")[0].trim() ?? "unknown";
  }
  try {
    // ponytail: shares checkout-initiate's limits (its own bucket); give it its own knobs if testers hit them.
    await requireRateLimit(supabase, tenantId, rateKey, "sandbox_event", knob("ratelimit_checkout_initiate_burst"), knob("ratelimit_checkout_initiate_refill"));
  } catch (e) {
    if (e instanceof RateLimitError) return rateLimitResponse(e);
    throw e;
  }

  const action = body.action as SandboxAction;
  if (!SANDBOX_ACTIONS.includes(action)) return json({ error: `action must be one of: ${SANDBOX_ACTIONS.join(", ")}` }, 400);
  if (action === "reset") {
    // Wipes every sandbox buyer of the app, so not with the key a shipped build carries.
    if (publishable) return json({ error: "reset needs the app's server key or the dashboard" }, 403);
    const { data, error } = await supabase.rpc("sandbox_reset", { p_tenant_id: tenantId });
    if (error) return json({ error: "reset_failed", detail: error.message }, 500);
    return json({ reset: true, removed: data, mode: "test" });
  }
  const email = typeof body.email === "string" ? body.email.trim().toLowerCase() : "";
  if (!email || email.length > 320 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return json({ error: "email is required" }, 400);
  const now = new Date();

  const productOf = async (sku: string) =>
    (await supabase.from("tenant_products")
      .select("id, sku, type, interval, trial_enabled, trial_duration_days, base_price_cents, base_currency")
      .eq("tenant_id", tenantId).eq("sku", sku).eq("active", true).maybeSingle()).data;

  if (action === "purchase") {
    const sku = typeof body.sku === "string" ? body.sku : "";
    if (!sku) return json({ error: "sku is required" }, 400);
    const outcome = body.outcome ?? "paid";
    if (outcome !== "paid" && outcome !== "failed") return json({ error: "outcome must be paid or failed" }, 400);
    const attemptId = normaliseAttemptId(body.attempt_id);
    if (body.attempt_id != null && !attemptId) return json({ error: "invalid attempt_id" }, 400);
    const product = await productOf(sku);
    if (!product) return json({ error: "product_not_found" }, 404);
    if (attemptId) {
      await attemptBestEffort(`sandbox open ${attemptId}`, () =>
        openAttempt(supabase, { attempt_id: attemptId, tenant_id: tenantId, provider: SANDBOX, mode: "test", email, plan: sku }));
    }
    if (outcome === "failed") {
      if (attemptId) {
        await attemptBestEffort(`sandbox decline ${attemptId}`, () =>
          closeAsFailed(supabase, attemptId, { stage: "provider", error_class: "sandbox_declined", error_code: "card_declined", error_message: "Sandbox: the tester chose a declined payment." }));
      }
      return json({ status: "failed", error_code: "card_declined", mode: "test" });
    }
    // One id per attempt, so a repeated "pay" of the same checkout is the same purchase, not a second one.
    const purchaseId = `sbx_${attemptId ?? crypto.randomUUID()}`;
    if (product.type === "consumable") {
      const g = await handleConsumablePurchase({
        tenantId, email, productId: product.id, stableTxnId: purchaseId, provider: SANDBOX, eventType: "sandbox.purchase", mode: "test",
      });
      if (!g.granted) return json({ error: "grant_refused", detail: g.reason ?? null }, 409);
      if (attemptId) await attemptBestEffort(`sandbox grant ${attemptId}`, () => closeAsGranted(supabase, attemptId));
      return json({ status: "paid", purchase_id: purchaseId, plan: sku, quantity: g.quantity, balance: g.balance ?? null, mode: "test" });
    }
    const f = purchaseFields(product, now);
    await handleSubscriptionEvent({
      email, provider: SANDBOX, customerId: null, subscriptionId: purchaseId, plan: sku, mode: "test", tenantId,
      eventType: "sandbox.purchase", attemptId, ...f,
    });
    // Read back what was granted: a timed pass gets its own window from the handler, not the one sent in.
    const { data: row } = await supabase.from("subscriptions").select("current_period_end")
      .eq("tenant_id", tenantId).eq("email", email).eq("mode", "test").maybeSingle();
    const end = row?.current_period_end ? new Date(row.current_period_end).toISOString() : f.periodEnd?.toISOString() ?? null;
    return json({ status: f.status, purchase_id: purchaseId, plan: sku, current_period_end: end, trial_end: f.trialEnd?.toISOString() ?? null, mode: "test" });
  }

  if (action === "advance" || (LIFECYCLE_ACTIONS as readonly string[]).includes(action)) {
    const { data: sub } = await supabase.from("subscriptions")
      .select("provider_subscription_id, plan, status, current_period_end, cancel_at_period_end, trial_end")
      .eq("tenant_id", tenantId).eq("mode", "test").eq("provider", SANDBOX).eq("email", email).maybeSingle();
    if (!sub?.provider_subscription_id) return json({ error: "no_sandbox_subscription" }, 404);
    const product = await productOf(sub.plan);
    if (action === "advance") {
      const steps = clockSteps(sub, product?.interval, product?.type === "subscription", Number(body.days), now);
      if ("error" in steps) return json({ error: steps.error }, 400);
      for (const { event, ...f } of steps) {
        await handleSubscriptionEvent({
          email: null, provider: SANDBOX, customerId: null, subscriptionId: sub.provider_subscription_id, plan: null,
          mode: "test", tenantId, eventType: `sandbox.advance.${event}`, ...f,
        });
      }
      const last = steps[steps.length - 1];
      return json({
        advanced_days: Number(body.days), events: steps.slice(1).map((x) => x.event), status: last.status, plan: sub.plan,
        cancel_at_period_end: last.cancelAtPeriodEnd, current_period_end: last.periodEnd?.toISOString() ?? null, mode: "test",
      });
    }
    if (product?.type !== "subscription") return json({ error: "not_a_subscription" }, 409);
    const f = lifecycleFields(action as LifecycleAction, sub, product.interval, now);
    if ("error" in f) return json({ error: f.error }, 409);
    // No email: the by-subscription-id path renewals and cancellations take from a real webhook.
    await handleSubscriptionEvent({
      email: null, provider: SANDBOX, customerId: null, subscriptionId: sub.provider_subscription_id, plan: null,
      mode: "test", tenantId, eventType: `sandbox.${action}`, ...f,
      // A provider's event always names the period; one that did not move keeps the current end.
      periodEnd: f.periodEnd ?? (sub.current_period_end ? new Date(sub.current_period_end) : null),
    });
    return json({
      status: f.status, plan: sub.plan, cancel_at_period_end: f.cancelAtPeriodEnd,
      current_period_end: (f.periodEnd ?? (sub.current_period_end ? new Date(sub.current_period_end) : null))?.toISOString() ?? null, mode: "test",
    });
  }

  // Refund / dispute: what every provider lane does — a pack's units move, the owner is alerted, and a
  // subscription's access is NOT changed (a refund is not a cancellation; fire `expire` for that).
  const purchaseId = typeof body.purchase_id === "string" && body.purchase_id.startsWith("sbx_") ? body.purchase_id.slice(0, 120) : null;
  if (action === "refund") {
    const percent = body.percent == null ? 100 : Number(body.percent);
    if (!(percent >= 1 && percent <= 100)) return json({ error: "percent must be 1–100" }, 400);
    const taken = purchaseId
      ? await handleConsumableRefund({ tenantId, provider: SANDBOX, stableTxnId: purchaseId, refundedMinor: Math.floor(percent), totalMinor: 100 })
      : 0;
    const alerted = await attemptBestEffort("sandbox refund alert", () =>
      deliverAlert(supabase, refundAlertDraft({ provider: SANDBOX, tenantId, paymentRef: purchaseId ?? `sbx_refund:${email}`, isFull: percent === 100, mode: "test" })));
    return json({ refunded: true, percent, units_taken: taken, alerted: alerted !== null, mode: "test" });
  }
  if (!purchaseId) return json({ error: "purchase_id is required" }, 400);
  const moved = await handleConsumableDispute({
    tenantId, provider: SANDBOX, stableTxnId: action === "dispute" ? purchaseId : null, disputeId: `dp_${purchaseId}`,
    outcome: action === "dispute" ? "opened" : "won",
  });
  const alerted = action === "dispute"
    ? await attemptBestEffort("sandbox dispute alert", () =>
      deliverAlert(supabase, chargebackAlertDraft({ provider: SANDBOX, tenantId, paymentRef: purchaseId, disputeStatus: "needs_response", mode: "test" })))
    : null;
  return json({ dispute: action === "dispute" ? "opened" : "won", units_moved: moved, alerted: alerted !== null, mode: "test" });
}

if (!Deno.env.get("CONFIG_SKIP_SERVE")) {
  Deno.serve(handleSandboxEvent);
}
