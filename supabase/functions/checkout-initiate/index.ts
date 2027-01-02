// supabase/functions/checkout-initiate/index.ts
//
// POST /functions/v1/checkout-initiate?apiKey=pk_live_…
//
// Mint a per-customer checkout for a product the SDK cannot construct a URL for on its own.
//
// WHY THIS EXISTS
// A Razorpay recurring plan has NO reusable payment link, and that is by design: an auth link
// authorises ONE customer's mandate, so it carries their contact/email/name. At catalogue-sync time
// there is no customer, which is why product sync answers "The contact field is required for
// recurring links" and why `tenant_providers.live_payment_links` stays `{sku:{}}` for subscriptions
// no matter how often an operator re-syncs.
//
// The per-customer lane already existed — `dashboard/lib/razorpay-subscription-initiator.ts` creates
// the Subscription and returns its `short_url`, and `POST /api/checkout-initiate` calls it. But that
// route is gated by `requireTenant()`, a dashboard COOKIE SESSION, while the SDK holds a publishable
// api key. So the SDK could never reach it: it fell back to payment links a subscription will never
// have, and the paywall's Continue button threw "no checkout URL for currency INR" on device with
// nothing connecting the two facts.
//
// This is that lane, authenticated the way the SDK actually authenticates — the same
// `resolve_tenant(apiKey)` + per-tenant rate limit that `/config` uses.
//
// THE SECRET NEVER LEAVES THE SERVER. The tenant's Razorpay secret is decrypted here via
// `tenant_providers_decrypt_key` (SECURITY DEFINER, granted to service_role) and used to call
// Razorpay directly. It is never returned, never logged, and never reaches the client.
//
// RECONCILIATION IS ALREADY WIRED. The subscription is created with the notes the shipped
// `razorpay-webhook` reads — `paycraft_email`, `paycraft_plan`, `paycraft_mode`,
// `paycraft_tenant_id`, `paycraft_product_id` — so `subscription.authenticated` / `.charged` flow
// into the existing entitlement handler with no further work.
//
// ATTEMPTS (migration 210). When the SDK sends `attempt_id`, this function opens that purchase attempt,
// forwards the id to the provider (Stripe `client_reference_id` + `metadata.attempt_id`, Razorpay
// `notes.attempt_id`) so the webhook closes the same record, moves it to `checkout_opened` on success and
// records every refusal on it (stage `server` for our own, `provider` when the PSP rejected the call).
// Without an id — an older SDK — nothing about the response changes.

import { createClient } from "https://esm.sh/@supabase/supabase-js@2.106.1";
import { RateLimitError, rateLimitResponse, requireRateLimit } from "../_shared/rate-limit.ts";
import { knob } from "../_shared/rconfig.ts"
import { preflight, withCors } from "../_shared/cors.ts";
import { pickByCurrency, returnUrls, stripeSessionForm } from "./stripe-session.ts";
import { razorpaySubscriptionPayload } from "./razorpay-subscription.ts";
import { razorpayCheckoutTarget, upiAuthAmount } from "./razorpay-return.ts";
import { orderAmount, orderNotes, orderPayload } from "./razorpay-order.ts";
import { buyerRef, type OfferCoupon, offerUsable, type OfferRow } from "../_shared/winback-offer.ts";
import { effectiveTrial } from "../_shared/trial.ts";
import {
  compEnd, COUPON_MESSAGES, couponRefusal, type CouponRow, discounted, grantRef, razorpayPlanCode, stripeCouponId,
} from "../_shared/coupon-code.ts";
import { handleConsumablePurchase } from "../_shared/consumable-handler.ts";
import { handleSubscriptionEvent } from "../_shared/subscription-handler.ts";
import { deviceCaller, identityMode, offerAllowed } from "../_shared/device-caller.ts";
import {
  attemptBestEffort,
  closeAsFailed,
  closeAsGranted,
  normaliseAttemptId,
  openAttempt,
  transitionAttempt,
} from "../_shared/payment-attempts.ts";

const RAZORPAY_API = "https://api.razorpay.com/v1";

/** The amount of one billing cycle of [planId], in minor units — null when Razorpay does not answer. */
async function razorpayPlanAmount(planId: string, keyId: string, keySecret: string): Promise<number | null> {
  try {
    const res = await fetch(`${RAZORPAY_API}/plans/${encodeURIComponent(planId)}`, {
      headers: { Authorization: "Basic " + btoa(`${keyId}:${keySecret}`) },
    });
    const amount = Number((await res.json())?.item?.amount);
    return res.ok && Number.isInteger(amount) && amount > 0 ? amount : null;
  } catch {
    return null;
  }
}

/**
 * The discounted copy of [fullPlanId] for [coupon] (migration 262): the one remembered on the coupon, else
 * made now — same period and interval, the amount reduced, rounded down — and remembered.
 */
async function discountedRazorpayPlan(
  // deno-lint-ignore no-explicit-any
  supabase: any, coupon: CouponRow, mode: string, fullPlanId: string, sku: string, keyId: string, keySecret: string,
): Promise<{ planId: string; amount: number } | { error: string }> {
  const auth = { Authorization: "Basic " + btoa(`${keyId}:${keySecret}`) };
  const fullRes = await fetch(`${RAZORPAY_API}/plans/${encodeURIComponent(fullPlanId)}`, { headers: auth });
  const full = await fullRes.json().catch(() => ({})) as { period?: string; interval?: number; item?: { amount?: number; currency?: string; name?: string } };
  const fullAmount = Number(full?.item?.amount);
  if (!fullRes.ok || !full.period || !Number.isInteger(fullAmount) || fullAmount <= 0) return { error: "coupon_not_supported" };
  const amount = discounted(fullAmount, coupon.percent_off);
  if (amount < 100) return { error: "coupon_amount_too_low" };
  const key = `${mode}:${fullPlanId}:${coupon.percent_off}`;
  const known = coupon.razorpay_discount_plan_ids?.[key];
  if (known) return { planId: known, amount };
  const res = await fetch(`${RAZORPAY_API}/plans`, {
    method: "POST",
    headers: { ...auth, "Content-Type": "application/json" },
    body: JSON.stringify({
      period: full.period,
      interval: full.interval ?? 1,
      item: { name: `${full.item?.name ?? sku} (${coupon.code}, ${coupon.percent_off}% off)`.slice(0, 250), amount, currency: full.item?.currency ?? "INR" },
      notes: { paycraft_coupon_id: coupon.id, paycraft_full_plan: fullPlanId },
    }),
  });
  const made = await res.json().catch(() => ({})) as { id?: string };
  if (!res.ok || !made.id) return { error: "coupon_not_supported" };
  // Best-effort: a lost write only means one more copy is made next time.
  await supabase.from("tenant_coupons")
    .update({ razorpay_discount_plan_ids: { ...(coupon.razorpay_discount_plan_ids ?? {}), [key]: made.id } })
    .eq("id", coupon.id);
  return { planId: made.id, amount };
}
const STRIPE_API = "https://api.stripe.com/v1";

interface CustomerInput {
  email?: string;
  name?: string | null;
  phone?: string | null;
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", "access-control-allow-origin": "*" },
  });
}

/**
 * Pick the plan id for the buyer's currency.
 *
 * Falls back to the single configured plan when there is exactly one: a tenant with an INR-only
 * Razorpay account has one plan, and refusing to serve it because the header said `en-US` would be
 * pedantry — the account can only charge INR either way. Two or more plans and no match is a real
 * ambiguity, so it fails rather than guessing which currency to bill.
 */
function resolvePlanId(
  byCurrency: Record<string, string> | null,
  currency: string | null,
): { planId: string; currency: string } | { error: string } {
  const map = byCurrency ?? {};
  const keys = Object.keys(map);
  if (keys.length === 0) return { error: "product has no Razorpay plan — sync it to Razorpay first" };
  if (currency && map[currency.toUpperCase()]) {
    return { planId: map[currency.toUpperCase()], currency: currency.toUpperCase() };
  }
  if (keys.length === 1) return { planId: map[keys[0]], currency: keys[0] };
  return {
    error:
      `no Razorpay plan for currency ${currency ?? "(unspecified)"} — ` +
      `this product has plans for ${keys.join(", ")}`,
  };
}

// Browser entry (cmp-paycraft-web): answer the CORS preflight, then add the CORS headers to
// every response — success and error alike — without touching the handler's own logic.
export async function handleCheckoutInitiate(req: Request): Promise<Response> {
  const pre = preflight(req);
  if (pre) return pre;
  try {
    return withCors(await handleCheckoutInitiateInner(req));
  } catch (e) {
    // An uncaught throw would otherwise reach the runtime as a bare 500 with no CORS headers,
    // which a browser reports as an opaque CORS failure instead of the real error.
    console.error("[checkout-initiate] unhandled", e);
    return withCors(
      new Response(JSON.stringify({ error: "internal_error" }), {
        status: 500,
        headers: { "content-type": "application/json" },
      }),
    );
  }
}

/**
 * The attempt this checkout belongs to (migration 210), when the SDK named one. Every exit after the
 * attempt is opened goes through [refuse] so the reason lands on the attempt — stage `server` for a
 * refusal of our own (no product, no price, no credentials), `provider` when the PSP rejected the call.
 * Attempt bookkeeping is best-effort: it never costs the buyer a checkout or changes a response.
 */
interface CheckoutAttemptCtx {
  attemptId: string | null;
  refuse(
    status: number,
    body: Record<string, unknown>,
    failure: { stage: "server" | "provider"; code: string | number; message: string },
  ): Promise<Response>;
  opened(providerSessionId: string, providerSubscriptionId: string | null): Promise<void>;
}

function checkoutAttemptCtx(
  // deno-lint-ignore no-explicit-any
  supabase: any,
  attemptId: string | null,
  provider: "stripe" | "razorpay",
): CheckoutAttemptCtx {
  return {
    attemptId,
    async refuse(status, body, failure) {
      if (attemptId) {
        await attemptBestEffort(`checkout-initiate fail ${attemptId}`, () =>
          closeAsFailed(supabase, attemptId, {
            stage: failure.stage,
            error_class: `${provider}_init`,
            error_code: failure.code,
            error_message: failure.message,
          }));
      }
      return json(body, status);
    },
    async opened(providerSessionId, providerSubscriptionId) {
      if (!attemptId) return;
      await attemptBestEffort(`checkout-initiate opened ${attemptId}`, () =>
        transitionAttempt(supabase, attemptId, "checkout_opened", {
          provider_session_id: providerSessionId,
          provider_subscription_id: providerSubscriptionId,
        }));
    },
  };
}

async function handleCheckoutInitiateInner(req: Request): Promise<Response> {
  if (req.method !== "POST") return json({ error: "method_not_allowed" }, 405);

  const url = new URL(req.url);
  const apiKey = url.searchParams.get("apiKey") ?? "";
  if (!apiKey) return json({ error: "missing_apiKey" }, 400);

  const body = await req.json().catch(() => ({} as Record<string, unknown>));
  const sku = typeof body.sku === "string" ? body.sku : null;
  const productId = typeof body.product_id === "string" ? body.product_id : null;
  const customer = (body.customer ?? {}) as CustomerInput;
  const requestedCurrency = typeof body.currency === "string" ? body.currency : null;
  // Which PSP the SDK routed this buyer to (the provider /config bound for their currency). Absent from
  // older SDKs, which only ever reached this lane for Razorpay.
  // `upi` is its own way to pay, processed by Razorpay: the same subscription, opened on PayCraft's pay page
  // with Razorpay Checkout showing UPI only (_shared/payment-options.ts).
  const upiOnly = body.provider === "upi";
  // The method the buyer already picked on the checkout page, so Razorpay opens on it instead of asking again.
  const pickedMethod: string | null = upiOnly
    ? "upi"
    : ["card", "netbanking", "wallet"].includes(String(body.method)) ? String(body.method) : null;
  const sandbox = body.provider === "sandbox";
  const provider = body.provider === "stripe" ? "stripe" : "razorpay";
  if (body.provider != null && body.provider !== "stripe" && body.provider !== "razorpay" && !upiOnly && !sandbox) {
    return json({ error: `provider ${String(body.provider)} has no server checkout` }, 400);
  }
  // The SDK's purchase-attempt id (paycraft-attempt-observability). Optional — older SDKs send none and
  // keep working; a malformed one is refused rather than stored.
  const attemptId = normaliseAttemptId(body.attempt_id);
  if (body.attempt_id != null && !attemptId) {
    return json({ error: "attempt_id must be 1–100 characters of A–Z a–z 0–9 _ . : -" }, 400);
  }

  if (!sku && !productId) return json({ error: "sku or product_id is required" }, 400);
  // Razorpay notifies the customer on the mandate it is about to authorise, so an address is not
  // optional here — and a blank one produces a subscription nobody can complete.
  if (!customer.email) return json({ error: "customer.email is required" }, 400);

  const supabase = createClient(
    Deno.env.get("SUPABASE_URL")!,
    Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
  );

  const { data: tenantId, error: resolveErr } = await supabase.rpc("resolve_tenant", {
    p_api_key: apiKey,
  });
  if (resolveErr || !tenantId) return json({ error: "invalid_apiKey" }, 401);

  const ipAddress = req.headers.get("x-forwarded-for")?.split(",")[0].trim() ?? "unknown";
  try {
    // Deliberately tighter than /config's 60/s: this mints a real payment object at a PSP on every
    // call, so a loose limit would let one leaked publishable key spray subscriptions.
    await requireRateLimit(supabase, tenantId, ipAddress, "checkout_initiate", knob("ratelimit_checkout_initiate_burst"), knob("ratelimit_checkout_initiate_refill"));
  } catch (e) {
    if (e instanceof RateLimitError) return rateLimitResponse(e);
    throw e;
  }

  // Same resolution order as /config — see the comment there. `x-paycraft-mode` first (one key per
  // app, so the prefix carries no mode), then the legacy `pk_test_` prefix, then live.
  //
  // This one selects CREDENTIALS, not just links, so getting it wrong charges a real card. The
  // default stays live for the same reason it does in /config: a silent test-mode checkout takes no
  // money and nothing surfaces the loss. A caller that wants test must say so.
  const modeHeader = req.headers.get("x-paycraft-mode")?.toLowerCase();
  const mode: "test" | "live" = modeHeader === "test" ? "test"
    : modeHeader === "live" ? "live"
    : apiKey.startsWith("pk_test_") ? "test" : "live";

  // PayCraft's own test payment (_shared/sandbox.ts): no provider, no credentials. The buyer is sent to the
  // sandbox pay page, where the tester picks the outcome; `sandbox-event` opens and closes the attempt.
  if (sandbox) {
    if (mode !== "test") return json({ error: "sandbox_is_test_only" }, 400);
    const { data: found } = await (productId
      ? supabase.from("tenant_products").select("sku").eq("tenant_id", tenantId).eq("active", true).eq("id", productId)
      : supabase.from("tenant_products").select("sku").eq("tenant_id", tenantId).eq("active", true).eq("sku", sku!)).maybeSingle();
    if (!found) return json({ error: "product_not_found" }, 404);
    const back = returnUrls(typeof body.return_url === "string" ? body.return_url : null, req.headers.get("origin"));
    const page = new URL("/pay/sandbox", Deno.env.get("PAYCRAFT_DASHBOARD_URL") || "https://paycraft.mobilebytesensei.com");
    page.searchParams.set("key", apiKey);
    page.searchParams.set("sku", found.sku);
    page.searchParams.set("email", customer.email);
    if (attemptId) page.searchParams.set("attempt", attemptId);
    if (!("error" in back)) {
      page.searchParams.set("success_url", back.success);
      page.searchParams.set("cancel_url", back.cancel);
    }
    return json({ url: page.toString(), provider: "sandbox", method: "sandbox", status: "created" });
  }

  // The attempt opens here — the app and the mode are known — so every refusal from now on is recorded
  // against it. A retried request finds it already open and leaves it as it is.
  if (attemptId) {
    await attemptBestEffort(`checkout-initiate open ${attemptId}`, () =>
      openAttempt(supabase, {
        attempt_id: attemptId,
        tenant_id: tenantId,
        provider,
        mode,
        email: customer.email!,
        plan: sku ?? null,
      }));
  }
  const attempt = checkoutAttemptCtx(supabase, attemptId, provider);
  try {
    return await checkoutForTenant(supabase, req, body, attempt, {
      tenantId, mode, provider, sku, productId, customer, requestedCurrency, upiOnly, pickedMethod,
    });
  } catch (e) {
    // An unexpected throw is a server failure of this attempt too; the outer handler still answers 500.
    if (attemptId) {
      await attemptBestEffort(`checkout-initiate crash ${attemptId}`, () =>
        closeAsFailed(supabase, attemptId, {
          stage: "server",
          error_class: `${provider}_init`,
          error_code: "internal_error",
          error_message: (e as Error)?.message ?? String(e),
        }));
    }
    throw e;
  }
}

async function checkoutForTenant(
  // deno-lint-ignore no-explicit-any
  supabase: any,
  req: Request,
  body: Record<string, unknown>,
  attempt: CheckoutAttemptCtx,
  c: {
    tenantId: string;
    mode: "test" | "live";
    provider: "stripe" | "razorpay";
    sku: string | null;
    productId: string | null;
    customer: CustomerInput;
    requestedCurrency: string | null;
    upiOnly: boolean;
    pickedMethod: string | null;
  },
): Promise<Response> {
  const { tenantId, mode, provider, sku, productId, customer, requestedCurrency, upiOnly, pickedMethod } = c;
  const productQuery = supabase
    .from("tenant_products")
    // One literal: supabase-js types the row from it (a concatenated string types it as an error).
    .select(
      "id, sku, type, interval, grant_quantity, base_price_cents, base_currency, pricing_mode, global_price_cents, global_currency, trial_enabled, trial_duration_days, razorpay_plan_id_by_currency, razorpay_plan_id_by_currency_test, display_name, stripe_price_id_by_currency, stripe_price_id_by_currency_test, live_stripe_ids_verified",
    )
    .eq("tenant_id", tenantId)
    .eq("active", true);
  const { data: product, error: productErr } = await (
    productId ? productQuery.eq("id", productId) : productQuery.eq("sku", sku!)
  ).maybeSingle();

  if (productErr) {
    return attempt.refuse(500, { error: `product lookup failed: ${productErr.message}` },
      { stage: "server", code: "product_lookup_failed", message: productErr.message });
  }
  if (!product) {
    return attempt.refuse(404, { error: "product_not_found" },
      { stage: "server", code: "product_not_found", message: `no active product ${productId ?? sku}` });
  }
  // A buyer-entered code (`coupon_code`). Checked HERE, against tenant_coupons — and refused by name when it
  // cannot be used, because a silent full-price checkout after "apply code" is a charge the buyer did not agree to.
  let coupon: CouponRow | null = null;
  const couponCode = typeof body.coupon_code === "string" ? body.coupon_code.trim().toUpperCase().slice(0, 64) : "";
  if (couponCode) {
    if (typeof body.offerId === "string" && body.offerId.length > 0) return refuseCoupon(attempt, "coupon_with_offer");
    const { data: row } = await supabase.from("tenant_coupons")
      .select("id,code,percent_off,duration,duration_in_months,max_redemptions,times_redeemed,redeem_by,applies_to_product_ids,active,razorpay_offer_id,razorpay_discount_plan_ids")
      .eq("tenant_id", tenantId).eq("code", couponCode).maybeSingle();
    const why = couponRefusal(row as CouponRow | null, product.id, Date.now());
    if (why) return refuseCoupon(attempt, why);
    coupon = row as CouponRow;
    // "Apply" on the checkout page: say what the code gives and start nothing. The same check the payment
    // itself passes, so the price the page then shows is the price the buyer is charged.
    if (body.coupon_check === true) {
      if (provider === "razorpay" && product.type === "subscription" && coupon.percent_off < 100 &&
          !razorpayPlanCode(coupon, effectiveTrial(product).days)) {
        return refuseCoupon(attempt, "coupon_not_supported");
      }
      return json({
        coupon: { code: coupon.code, percent_off: coupon.percent_off, duration: coupon.duration, duration_in_months: coupon.duration_in_months },
      }, 200);
    }
    // 100% off: nothing to charge (Razorpay refuses a zero amount), so PayCraft grants it itself.
    if (coupon.percent_off >= 100) {
      return await couponGrant(supabase, req, body, tenantId, mode, product, customer.email!, coupon, attempt);
    }
  }

  // A one-time product on Stripe gets a `payment` session: the web SDK sends every Stripe buy from a page
  // through here so the buyer returns to the site (a payment link strands them on Stripe's page), and the
  // 409 this used to return broke every web lifetime purchase (Status Saver pro-lifetime, 2026-11-23).
  // A one-time product on Razorpay (or UPI) gets an ORDER paid on PayCraft's pay page — see razorpay-order.ts.
  if (product.type !== "subscription" && provider !== "stripe") {
    return await razorpayOrderCheckout(supabase, req, body, tenantId, mode, product, customer, requestedCurrency, upiOnly, attempt, pickedMethod, coupon);
  }

  // A win-back offer (the exit survey's discount). Refused — not silently dropped — when it is not this
  // buyer's or no longer live: the buyer clicked "claim 50% off", so charging full price without saying so
  // would be worse than an error the SDK turns into "this offer has ended" before a normal checkout.
  // Migration 239's per-app switch: under enforce the offer also needs the caller's optional `deviceToken` to be a
  // VERIFIED device whose email is the checkout email (an email typed at checkout proves nothing). Otherwise the
  // same 409 offer_not_usable — the SDK retries at full price, so the checkout itself is never refused. The SDKs
  // send `deviceToken` from 3.1.0 (paycraft-device-identity-hardening 03 / 04); off and warn behave as before.
  let winback: { offer: OfferRow; coupon: OfferCoupon } | null = null;
  if (typeof body.offerId === "string" && body.offerId.length > 0) {
    const token = typeof body.deviceToken === "string" ? body.deviceToken.slice(0, 200) : null;
    const caller = await deviceCaller(supabase, tenantId, token, "checkout-initiate");
    winback = offerAllowed(caller, await identityMode(supabase, tenantId), customer.email!)
      ? await usableOffer(supabase, tenantId, body.offerId, customer.email!, typeof body.deviceRef === "string" ? body.deviceRef : null)
      : null;
    if (!winback) {
      return attempt.refuse(409, { error: "offer_not_usable" },
        { stage: "server", code: "offer_not_usable", message: "win-back offer expired, redeemed or not this buyer's" });
    }
  }

  if (provider === "stripe") {
    return await stripeCheckout(supabase, req, body, tenantId, mode, product, customer, requestedCurrency, winback, attempt, coupon);
  }
  // How this code can discount a Razorpay plan (_shared/coupon-code.ts razorpayPlanCode), or not at all.
  const planCode = coupon ? razorpayPlanCode(coupon, effectiveTrial(product).days) : null;
  if (coupon && !planCode) return refuseCoupon(attempt, "coupon_not_supported");
  const firstPeriodCode = planCode === "first_period";

  // Plan ids are ACCOUNT-scoped per mode: a test key cannot see a live plan. Sending the live map in
  // test mode answered "The ID provided is invalid or could not be found", so no app could take a
  // test-mode Razorpay subscription — and no webhook round-trip could be proven without real money.
  const resolved = resolvePlanId(
    (mode === "test" ? product.razorpay_plan_id_by_currency_test : product.razorpay_plan_id_by_currency) as
      | Record<string, string>
      | null,
    requestedCurrency,
  );
  if ("error" in resolved) {
    return attempt.refuse(409, { error: resolved.error }, { stage: "server", code: "no_plan_for_currency", message: resolved.error });
  }
  // UPI moves rupees only: a plan in another currency cannot be paid by UPI, so say so rather than open a
  // card-less checkout the buyer cannot complete.
  if (upiOnly && resolved.currency !== "INR") {
    return attempt.refuse(409, { error: "upi_needs_inr", currency: resolved.currency },
      { stage: "server", code: "upi_needs_inr", message: `UPI checkout asked for a ${resolved.currency} plan` });
  }

  // `tenant_psp_credential_resolve`, NOT `tenant_providers_decrypt_key`. The latter is the
  // DASHBOARD's wrapper and gates on `auth.uid()` membership, so it raises `forbidden` for a
  // service-role caller that has no user — which surfaced here as the misleading "razorpay live
  // credentials not configured for this tenant" while the credentials were present and correct.
  // The resolver underneath is service_role-granted and carries no uid check, because authorisation
  // on this path is the api key: `resolve_tenant` above already proved the caller owns this tenant.
  const { data: keys, error: keyErr } = await supabase
    .rpc("tenant_psp_credential_resolve", {
      p_tenant_id: tenantId,
      p_provider: "razorpay",
      p_mode: mode,
    })
    .single();
  const keyId = (keys as { key_id?: string } | null)?.key_id;
  const keySecret = (keys as { secret_key?: string } | null)?.secret_key;
  if (keyErr || !keyId || !keySecret) {
    const error = `razorpay ${mode} credentials not configured for this tenant`;
    return attempt.refuse(409, { error }, { stage: "server", code: "credentials_missing", message: error });
  }

  let firstPeriod: { couponId: string; amountMinor: number; currency: string; label: string; startAt: number } | null = null;
  if (firstPeriodCode) {
    // The plan's own amount, read from Razorpay: the price the buyer would otherwise be charged.
    const planAmount = await razorpayPlanAmount(resolved.planId, keyId, keySecret);
    if (!planAmount || planAmount <= 0) return refuseCoupon(attempt, "coupon_not_supported");
    const amountMinor = discounted(planAmount, coupon!.percent_off);
    if (amountMinor < 100) return refuseCoupon(attempt, "coupon_amount_too_low");
    const now = new Date();
    firstPeriod = {
      couponId: coupon!.id,
      amountMinor,
      currency: resolved.currency,
      label: `${product.sku} first period, ${coupon!.percent_off}% off (${coupon!.code})`,
      startAt: Math.floor(compEnd({ duration: "once", duration_in_months: null }, String(product.interval ?? "month"), now).getTime() / 1000),
    };
  }

  // A code for the subscription's life: a discounted copy of the plan, made at Razorpay once and remembered.
  let planId = resolved.planId;
  let discountedPlanAmount: number | null = null;
  if (planCode === "discounted_plan") {
    const made = await discountedRazorpayPlan(supabase, coupon!, mode, resolved.planId, product.sku, keyId, keySecret);
    if ("error" in made) return refuseCoupon(attempt, made.error);
    planId = made.planId;
    discountedPlanAmount = made.amount;
  }

  const payload = razorpaySubscriptionPayload({
    firstPeriod,
    couponNote: planCode === "discounted_plan" ? coupon!.id : null,
    planId,
    interval: String(product.interval ?? "month"),
    email: customer.email!,
    phone: customer.phone,
    name: customer.name,
    tenantId,
    productId: product.id,
    sku: product.sku,
    mode,
    trialDays: effectiveTrial(product).days, // the rule /config advertises (_shared/trial.ts)
    nowSeconds: Math.floor(Date.now() / 1000),
    attemptId: attempt.attemptId,
    winback: winback?.coupon.razorpay_offer_id
      ? { razorpayOfferId: winback.coupon.razorpay_offer_id, offerId: winback.offer.id }
      : null,
    coupon: coupon?.razorpay_offer_id ? { razorpayOfferId: coupon.razorpay_offer_id, couponId: coupon.id } : null,
  });

  const rzpRes = await fetch(`${RAZORPAY_API}/subscriptions`, {
    method: "POST",
    headers: {
      Authorization: "Basic " + btoa(`${keyId}:${keySecret}`),
      "Content-Type": "application/json",
    },
    body: JSON.stringify(payload),
  });
  const rzpJson = await rzpRes.json().catch(() => ({}));

  if (!rzpRes.ok) {
    // Surface Razorpay's own description. A generic 500 here is what sent the last investigation
    // chasing credentials that were fine all along.
    const detail = rzpJson?.error?.description ?? `razorpay ${rzpRes.status}`;
    return attempt.refuse(502, { error: `razorpay: ${detail}`, provider: "razorpay" },
      { stage: "provider", code: rzpJson?.error?.code ?? rzpRes.status, message: detail });
  }
  if (!rzpJson?.id || !rzpJson?.short_url) {
    return attempt.refuse(502, { error: "razorpay returned a subscription with no short_url" },
      { stage: "provider", code: "no_short_url", message: "razorpay returned a subscription with no short_url" });
  }

  // Best-effort audit. A failure to write the log must not cost the buyer a checkout they can use.
  await supabase
    .rpc("audit_log_emit", {
      p_tenant_id: tenantId,
      p_actor_user_id: null,
      p_actor_type: "sdk",
      p_action: "checkout.initiated",
      p_resource: `tenant_products:id=${product.id}`,
      p_after: {
        provider: "razorpay",
        subscription_id: rzpJson.id,
        plan_id: resolved.planId,
        currency: resolved.currency,
        mode,
        attempt_id: attempt.attemptId,
      },
    })
    .then(
      () => {},
      () => {},
    );

  // Bring the buyer BACK to the site afterwards, as Stripe does with success_url: a browser checkout with a
  // valid return_url goes to PayCraft's pay page (Razorpay Checkout + redirect). Anything else — KMP apps,
  // a missing Origin, a return_url on another site — keeps the hosted short_url. See razorpay-return.ts.
  const target = razorpayCheckoutTarget({
    subscriptionId: rzpJson.id,
    shortUrl: rzpJson.short_url,
    tenantId,
    mode,
    keyId,
    payBase: Deno.env.get("PAYCRAFT_DASHBOARD_URL") || "https://paycraft.mobilebytesensei.com",
    returnUrl: typeof body.return_url === "string" ? body.return_url : null,
    origin: req.headers.get("origin"),
    email: customer.email ?? null,
    productName: (product.display_name as string | null) ?? product.sku,
    method: pickedMethod,
    // For the pay page's direct UPI QR: the plan's own amount, asked of Razorpay (never derived from our price).
    // A first-period code is charged up front instead: that discounted amount is what is authorised.
    amount: !upiOnly
      ? null
      : firstPeriod
      ? firstPeriod.amountMinor
      : upiAuthAmount(discountedPlanAmount ?? await razorpayPlanAmount(resolved.planId, keyId, keySecret), effectiveTrial(product).days),
    contact: customer.phone,
  });
  let checkoutUrl = rzpJson.short_url;
  if (target.row) {
    // A failed write falls back to the hosted page: the buyer can still pay, they just are not returned.
    const { error: retErr } = await supabase.from("razorpay_checkout_returns").upsert(target.row);
    if (!retErr) checkoutUrl = target.url;
    else console.error("[checkout-initiate] razorpay return row:", retErr.message);
  }

  await attempt.opened(rzpJson.id, rzpJson.id);
  return json({
    url: checkoutUrl,
    provider: "razorpay",
    method: upiOnly ? "upi" : "razorpay",
    currency: resolved.currency,
    subscription_id: rzpJson.id,
    status: rzpJson.status ?? "created",
  });
}

/**
 * The Razorpay one-time lane: an Order for the product's price in the buyer's currency, paid on PayCraft's pay
 * page (which shows UPI only when the buyer chose UPI) and granted by `razorpay-webhook` on `payment.captured`.
 */
async function razorpayOrderCheckout(
  // deno-lint-ignore no-explicit-any
  supabase: any,
  req: Request,
  body: Record<string, unknown>,
  tenantId: string,
  mode: "test" | "live",
  // deno-lint-ignore no-explicit-any
  product: any,
  customer: CustomerInput,
  requestedCurrency: string | null,
  upiOnly: boolean,
  attempt: CheckoutAttemptCtx,
  pickedMethod: string | null = null,
  coupon: CouponRow | null = null,
): Promise<Response> {
  const currency = (requestedCurrency ?? (upiOnly ? "INR" : product.base_currency ?? "INR")).toUpperCase();
  if (upiOnly && currency !== "INR") {
    return attempt.refuse(409, { error: "upi_needs_inr", currency },
      { stage: "server", code: "upi_needs_inr", message: `UPI checkout asked for ${currency}` });
  }
  const { data: pricing } = await supabase
    .from("tenant_pricing")
    .select("currency, amount_cents")
    .eq("tenant_id", tenantId)
    .eq("product_id", product.id);
  const price = orderAmount(product, pricing ?? [], currency);
  if ("error" in price) {
    return attempt.refuse(409, { error: price.error }, { stage: "server", code: "no_price_for_currency", message: price.error });
  }
  if (coupon) {
    price.amount = discounted(price.amount, coupon.percent_off);
    // Razorpay's smallest order is 100 minor units (₹1).
    if (price.amount < 100) return refuseCoupon(attempt, "coupon_amount_too_low");
  }

  const { data: keys, error: keyErr } = await supabase
    .rpc("tenant_psp_credential_resolve", { p_tenant_id: tenantId, p_provider: "razorpay", p_mode: mode })
    .single();
  const keyId = (keys as { key_id?: string } | null)?.key_id;
  const keySecret = (keys as { secret_key?: string } | null)?.secret_key;
  if (keyErr || !keyId || !keySecret) {
    const error = `razorpay ${mode} credentials not configured for this tenant`;
    return attempt.refuse(409, { error }, { stage: "server", code: "credentials_missing", message: error });
  }

  const notes = orderNotes({
    email: customer.email!, tenantId, productId: product.id, sku: product.sku, mode, attemptId: attempt.attemptId,
    couponId: coupon?.id ?? null,
  });
  const rzpRes = await fetch(`${RAZORPAY_API}/orders`, {
    method: "POST",
    headers: { Authorization: "Basic " + btoa(`${keyId}:${keySecret}`), "Content-Type": "application/json" },
    body: JSON.stringify(orderPayload(price.amount, price.currency, notes, Date.now())),
  });
  const rzpJson = await rzpRes.json().catch(() => ({}));
  if (!rzpRes.ok || !rzpJson?.id) {
    const detail = rzpJson?.error?.description ?? `razorpay ${rzpRes.status}`;
    return attempt.refuse(502, { error: `razorpay: ${detail}`, provider: "razorpay" },
      { stage: "provider", code: rzpJson?.error?.code ?? rzpRes.status, message: detail });
  }

  const payBase = Deno.env.get("PAYCRAFT_DASHBOARD_URL") || "https://paycraft.mobilebytesensei.com";
  const target = razorpayCheckoutTarget({
    subscriptionId: rzpJson.id,
    shortUrl: `${payBase.replace(/\/+$/, "")}/pay/razorpay/${rzpJson.id}`, // an order has no hosted page; "retry" is this page
    tenantId,
    mode,
    keyId,
    payBase,
    returnUrl: typeof body.return_url === "string" ? body.return_url : null,
    origin: req.headers.get("origin"),
    email: customer.email ?? null,
    productName: (product.display_name as string | null) ?? product.sku,
    method: pickedMethod,
    notes,
    amount: price.amount,
    contact: customer.phone,
  });
  // Unlike a subscription there is no fallback page: without the stored row the buyer cannot pay at all.
  const { error: retErr } = target.row
    ? await supabase.from("razorpay_checkout_returns").upsert(target.row)
    : { error: { message: "order id not accepted" } };
  if (retErr) {
    return attempt.refuse(500, { error: "checkout_store_failed" },
      { stage: "server", code: "checkout_store_failed", message: retErr.message });
  }

  await attempt.opened(rzpJson.id, null);
  return json({
    url: target.url,
    provider: "razorpay",
    method: upiOnly ? "upi" : "razorpay",
    currency: price.currency,
    order_id: rzpJson.id,
    status: rzpJson.status ?? "created",
  });
}

/**
 * The Stripe lane: a per-customer Checkout Session for the product's Stripe price in the buyer's currency.
 * Pure parts (price pick, return urls, form) live in stripe-session.ts.
 */
async function stripeCheckout(
  // deno-lint-ignore no-explicit-any
  supabase: any,
  req: Request,
  body: Record<string, unknown>,
  tenantId: string,
  mode: "test" | "live",
  // deno-lint-ignore no-explicit-any
  product: any,
  customer: CustomerInput,
  requestedCurrency: string | null,
  winback: { offer: OfferRow; coupon: OfferCoupon } | null,
  attempt: CheckoutAttemptCtx,
  coupon: CouponRow | null = null,
): Promise<Response> {
  // Stripe ids are ACCOUNT-scoped per mode (migration 147). A live column not yet verified by a live
  // sync may still hold test ids, which would fail at Stripe with a confusing "No such price".
  if (mode === "live" && product.live_stripe_ids_verified === false) {
    const error = "live Stripe prices are not verified for this product — run a live Stripe sync";
    return attempt.refuse(409, { error }, { stage: "server", code: "live_prices_unverified", message: error });
  }
  const priceMap = (mode === "test" ? product.stripe_price_id_by_currency_test : product.stripe_price_id_by_currency) as
    | Record<string, string>
    | null;
  const price = pickByCurrency(priceMap, requestedCurrency, `${mode} Stripe price`);
  if ("error" in price) {
    return attempt.refuse(409, { error: price.error }, { stage: "server", code: "no_price_for_currency", message: price.error });
  }

  const back = returnUrls(typeof body.return_url === "string" ? body.return_url : null, req.headers.get("origin"));
  if ("error" in back) {
    return attempt.refuse(400, { error: back.error }, { stage: "server", code: "bad_return_url", message: back.error });
  }

  const { data: keys, error: keyErr } = await supabase
    .rpc("tenant_psp_credential_resolve", { p_tenant_id: tenantId, p_provider: "stripe", p_mode: mode })
    .single();
  const secret = (keys as { secret_key?: string } | null)?.secret_key;
  if (keyErr || !secret) {
    const error = `stripe ${mode} credentials not configured for this tenant`;
    return attempt.refuse(409, { error }, { stage: "server", code: "credentials_missing", message: error });
  }

  // The code's Stripe coupon, created on first use in this account (test and live each have their own).
  const codeCoupon = coupon ? stripeCouponId(coupon) : null;
  if (coupon && codeCoupon) {
    const f = new URLSearchParams({ id: codeCoupon, percent_off: String(coupon.percent_off), duration: coupon.duration, name: coupon.code.slice(0, 40) });
    if (coupon.duration === "repeating") f.set("duration_in_months", String(coupon.duration_in_months ?? 1));
    const made = await fetch(`${STRIPE_API}/coupons`, {
      method: "POST",
      headers: { Authorization: `Bearer ${secret}`, "Content-Type": "application/x-www-form-urlencoded" },
      body: f.toString(),
    });
    if (!made.ok) {
      const err = await made.json().catch(() => ({}));
      if (err?.error?.code !== "resource_already_exists") {
        const detail = err?.error?.message ?? `stripe ${made.status}`;
        return attempt.refuse(502, { error: `stripe: ${detail}`, provider: "stripe" },
          { stage: "provider", code: err?.error?.code ?? made.status, message: detail });
      }
    }
  }

  const res = await fetch(`${STRIPE_API}/checkout/sessions`, {
    method: "POST",
    headers: { Authorization: `Bearer ${secret}`, "Content-Type": "application/x-www-form-urlencoded" },
    body: stripeSessionForm({
      priceId: price.id,
      email: customer.email!,
      sku: product.sku,
      tenantId,
      productId: product.id,
      mode,
      trialDays: effectiveTrial(product).days,
      oneTime: product.type !== "subscription",
      success: back.success,
      cancel: back.cancel,
      discount: winback
        ? { promotionCodeId: winback.coupon.stripe_promotion_code_id, couponId: winback.coupon.stripe_coupon_id }
        : codeCoupon ? { promotionCodeId: null, couponId: codeCoupon } : null,
      couponId: coupon?.id ?? null,
      winbackOfferId: winback?.offer.id ?? null,
      attemptId: attempt.attemptId,
    }),
  });
  const session = await res.json().catch(() => ({}));
  if (!res.ok) {
    const detail = session?.error?.message ?? `stripe ${res.status}`;
    return attempt.refuse(502, { error: `stripe: ${detail}`, provider: "stripe" },
      { stage: "provider", code: session?.error?.code ?? res.status, message: detail });
  }
  if (!session?.id || !session?.url) {
    return attempt.refuse(502, { error: "stripe returned a session with no url" },
      { stage: "provider", code: "no_session_url", message: "stripe returned a session with no url" });
  }

  await supabase
    .rpc("audit_log_emit", {
      p_tenant_id: tenantId,
      p_actor_user_id: null,
      p_actor_type: "sdk",
      p_action: "checkout.initiated",
      p_resource: `tenant_products:id=${product.id}`,
      p_after: {
        provider: "stripe",
        session_id: session.id,
        price_id: price.id,
        currency: price.currency,
        mode,
        attempt_id: attempt.attemptId,
      },
    })
    .then(
      () => {},
      () => {},
    );

  await attempt.opened(session.id, null);
  return json({
    url: session.url,
    provider: "stripe",
    method: "stripe",
    currency: price.currency,
    session_id: session.id,
    status: session.status ?? "open",
  });
}

function refuseCoupon(attempt: CheckoutAttemptCtx, code: string, status = 422): Promise<Response> {
  return attempt.refuse(status, { error: code, message: COUPON_MESSAGES[code] ?? code },
    { stage: "server", code, message: COUPON_MESSAGES[code] ?? code });
}

/**
 * A 100%-off code: no provider is involved. The redemption is taken first (atomic — one per buyer per code,
 * and never past max_redemptions), then the product is granted the way a paid purchase of it would be:
 * units to the balance ledger, access as an entitlement. A failed grant gives the redemption back.
 */
async function couponGrant(
  // deno-lint-ignore no-explicit-any
  supabase: any,
  req: Request,
  body: Record<string, unknown>,
  tenantId: string,
  mode: "test" | "live",
  // deno-lint-ignore no-explicit-any
  product: any,
  email: string,
  coupon: CouponRow,
  attempt: CheckoutAttemptCtx,
): Promise<Response> {
  const isPlan = product.type === "subscription";
  if (isPlan) {
    // A comp must not overwrite a subscription a provider is still billing.
    const { data: live } = await supabase.from("subscriptions").select("id")
      .eq("tenant_id", tenantId).eq("mode", mode).ilike("email", email)
      .in("status", ["active", "trialing"]).gt("current_period_end", new Date().toISOString()).limit(1);
    if (live?.length) return refuseCoupon(attempt, "coupon_already_subscribed", 409);
  }
  const ref = grantRef(coupon.id, mode, email);
  const { data: outcome, error: redeemErr } = await supabase.rpc("tenant_coupon_redeem", {
    p_tenant_id: tenantId, p_coupon_id: coupon.id, p_email: email, p_sku: product.sku, p_mode: mode, p_kind: "granted", p_ref: ref,
  });
  if (redeemErr) {
    return attempt.refuse(500, { error: "coupon_redeem_failed" }, { stage: "server", code: "coupon_redeem_failed", message: redeemErr.message });
  }
  if (outcome === "duplicate") return refuseCoupon(attempt, "coupon_already_used", 409);
  if (outcome !== "ok") return refuseCoupon(attempt, "coupon_exhausted");

  const units = product.type === "consumable" || Number(product.grant_quantity ?? 0) > 0;
  let credited: { quantity: number; balance?: number } | null = null;
  try {
    if (units) {
      const g = await handleConsumablePurchase({
        tenantId, email, productId: product.id, stableTxnId: ref, provider: "coupon", eventType: "coupon.granted", mode,
      });
      if (!g.granted) throw new Error(g.reason ?? "grant refused");
      credited = { quantity: g.quantity, balance: g.balance };
      if (attempt.attemptId) {
        await attemptBestEffort(`coupon grant ${attempt.attemptId}`, () => closeAsGranted(supabase, attempt.attemptId!));
      }
    } else {
      const now = new Date();
      await handleSubscriptionEvent({
        email,
        provider: "custom",
        customerId: null,
        subscriptionId: ref,
        plan: product.sku,
        status: "active",
        mode,
        periodStart: now,
        // A one-time product: the handler turns this into the product's own window (a timed pass) or keeps it (lifetime).
        periodEnd: isPlan ? compEnd(coupon, product.interval, now) : new Date(now.getTime() + 100 * 365 * 24 * 60 * 60 * 1000),
        cancelAtPeriodEnd: isPlan,
        trialStart: null,
        trialEnd: null,
        tenantId,
        eventType: "coupon.granted",
        attemptId: attempt.attemptId,
      });
    }
  } catch (e) {
    await supabase.rpc("tenant_coupon_unredeem", { p_tenant_id: tenantId, p_ref: ref }).then(() => {}, () => {});
    return attempt.refuse(500, { error: "coupon_grant_failed" },
      { stage: "server", code: "coupon_grant_failed", message: (e as Error).message });
  }

  await supabase.rpc("audit_log_emit", {
    p_tenant_id: tenantId, p_actor_user_id: null, p_actor_type: "sdk", p_action: "checkout.coupon_granted",
    p_resource: `tenant_products:id=${product.id}`,
    p_after: { coupon_id: coupon.id, code: coupon.code, mode, email, sku: product.sku, units: credited?.quantity ?? null },
  }).then(() => {}, () => {});

  const back = returnUrls(typeof body.return_url === "string" ? body.return_url : null, req.headers.get("origin"));
  return json({
    url: "error" in back ? null : back.success,
    provider: "coupon",
    method: "coupon",
    status: "granted",
    granted: true,
    coupon: { code: coupon.code, percent_off: coupon.percent_off },
    ...(credited ? { quantity: credited.quantity, balance: credited.balance } : {}),
  });
}

// CONFIG_SKIP_SERVE mirrors the /config test harness: importing this module in a test must not bind
// a port.
if (!Deno.env.get("CONFIG_SKIP_SERVE")) {
  Deno.serve(handleCheckoutInitiate);
}

/**
 * The win-back offer [offerId] if THIS buyer may use it now — matched on their account (the checkout email) or the
 * device the offer was made to — and marks it applied. Null when it is someone else's, expired, redeemed, or its
 * coupon is no longer live.
 */
async function usableOffer(
  // deno-lint-ignore no-explicit-any
  supabase: any,
  tenantId: string,
  offerId: string,
  email: string,
  deviceRef: string | null,
): Promise<{ offer: OfferRow; coupon: OfferCoupon } | null> {
  const { data: offer } = await supabase.from("winback_offers")
    .select("id,tenant_id,user_ref,coupon_id,expires_at,redeemed_at").eq("id", offerId).eq("tenant_id", tenantId).maybeSingle();
  if (!offer) return null;
  const { data: coupon } = await supabase.from("tenant_coupons")
    .select("id,percent_off,duration,duration_in_months,active,redeem_by,max_redemptions,times_redeemed,stripe_coupon_id,stripe_promotion_code_id,razorpay_offer_id,googleplay_offer_ids,appstore_offer_ids")
    .eq("id", offer.coupon_id).maybeSingle();
  if (!coupon) return null;
  const refs = [await buyerRef(tenantId, email, null), deviceRef ? await buyerRef(tenantId, null, deviceRef) : null];
  if (!refs.some((r) => offerUsable(offer, coupon, tenantId, r))) return null;
  // applied_ref: the account this checkout runs as — the webhook marks the offer redeemed when it pays.
  await supabase.from("winback_offers").update({ applied_at: new Date().toISOString(), applied_ref: refs[0] }).eq("id", offer.id);
  return { offer, coupon };
}
