import { serve } from "https://deno.land/std@0.177.0/http/server.ts";
import { withWebhookRateLimit } from "../_shared/webhook-rate-limit.ts";
import { tenantIdFromPath } from "../_shared/webhook-path.ts";
import { recordAttempt } from "../_shared/checkout-attempts.ts";
import { attemptFromSession, invoiceSubscriptionId, skuForStripePrice, stripeEventTenant, subscriptionPeriod, type StripePricedProduct } from "../_shared/stripe-shape.ts";
import Stripe from "https://esm.sh/stripe@14.0.0?target=deno";
import { createClient, type SupabaseClient } from "https://esm.sh/@supabase/supabase-js@2.106.1?target=deno";
import { handleConsumableDispute, handleConsumablePurchase, handleConsumableRefund } from "../_shared/consumable-handler.ts";
import { recordPaidCoupon } from "../_shared/coupon-code.ts";
import { handleSubscriptionEvent } from "../_shared/subscription-handler.ts";
import { onPaymentFailed, onPaymentRecovered, onSubscriptionEnded, supabaseIssueStore } from "../_shared/billing-issues.ts";
import { deliverAlert } from "../_shared/alert-channels.ts";
import { chargebackAlertDraft, refundAlertDraft } from "../_shared/refund.ts";
import { sendEmail } from "../_shared/email.ts";
import {
  attemptBestEffort,
  closeAsFailed,
  closeAsGranted,
  noteWebhookSignatureFailure,
  recordProviderOutcome,
  resolveAttemptIdFromStripe,
  transitionAttempt,
} from "../_shared/payment-attempts.ts";

/**
 * Multi-tenant Stripe webhook receiver.
 *
 * URL shapes:
 *   /functions/v1/stripe-webhook/{tenant_id}   — multi-tenant (preferred)
 *   /functions/v1/stripe-webhook               — single-tenant (legacy)
 *
 * Credential resolution order:
 *   1. If {tenant_id} in path → load test/live webhook secrets + secret keys
 *      from `tenant_providers` (via tenant_providers_decrypt_for_webhook RPC,
 *      service-role only). This is the path Manual-API-keys + per-tenant
 *      Stripe CLI tunnels use, and is why the older env-var-only handler
 *      returned 500 for every event.
 *   2. Otherwise fall back to env vars (legacy single-tenant self-hosters).
 *
 * Behavior for unhandled event types (product.created, plan.created,
 * price.created, payment_link.created, …): explicit 200 ack with `ignored:
 * true` payload — Stripe stops retrying immediately, so the CLI no longer
 * floods the terminal with 500s for events we don't care about.
 *
 * Attempts (migration 210): a Checkout Session carries the SDK's attempt id
 * (`metadata.attempt_id`, else `client_reference_id`, set by checkout-initiate).
 * A settled session moves that attempt to `provider_result` (paid_at = the
 * event's time) and the entitlement write closes it as granted; an expired or
 * failed session closes it abandoned / failed; a processing error closes it
 * failed at stage `webhook`; a signature failure is noted on its timeline.
 * All of it best-effort — attempt bookkeeping never changes a response.
 */

/** Checkout Session events — the only ones whose object is the session the SDK's attempt id rides on. */
const SESSION_EVENTS = new Set([
  "checkout.session.completed",
  "checkout.session.async_payment_succeeded",
  "checkout.session.async_payment_failed",
  "checkout.session.expired",
]);

/** A settled session: card payments arrive "paid", trials and 100%-off checkouts "no_payment_required". */
function sessionSettled(session: { payment_status?: string | null }): boolean {
  return !session.payment_status || session.payment_status === "paid" || session.payment_status === "no_payment_required";
}

const SUPABASE_URL = Deno.env.get("SUPABASE_URL") || "http://kong:8000";
const SERVICE_ROLE = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "";

// Legacy env fallbacks (single-tenant self-hosters).
// Test mode reads the PAYCRAFT_STRIPE_TEST_* names /paycraft-adopt sets FIRST. Reading only the
// unprefixed names made a test event fall through to STRIPE_WEBHOOK_SECRET / STRIPE_SECRET_KEY — the
// LIVE pair — so every test-mode webhook failed signature verification.
const envTestSecretKey =
  Deno.env.get("PAYCRAFT_STRIPE_TEST_SECRET_KEY") || Deno.env.get("STRIPE_TEST_SECRET_KEY") ||
  Deno.env.get("STRIPE_SECRET_KEY") || "";
// Live resolves to STRIPE_SECRET_KEY by its OWN chain — never through envTestSecretKey, which prefers the
// PAYCRAFT_STRIPE_TEST_* key and would hand a live event a test key.
const envLiveSecretKey = Deno.env.get("STRIPE_LIVE_SECRET_KEY") || Deno.env.get("STRIPE_SECRET_KEY") || "";
const envTestWebhookSecret =
  Deno.env.get("PAYCRAFT_STRIPE_TEST_WEBHOOK_SECRET") || Deno.env.get("STRIPE_TEST_WEBHOOK_SECRET") ||
  Deno.env.get("STRIPE_WEBHOOK_SECRET") || "";
const envLiveWebhookSecret =
  Deno.env.get("STRIPE_LIVE_WEBHOOK_SECRET") || Deno.env.get("STRIPE_WEBHOOK_SECRET") || "";

interface TenantCreds {
  secretKey: string;
  webhookSecret: string;
}

/**
 * Pull per-tenant Stripe credentials from the database. Returns null when
 * the tenant has no row OR the requested mode isn't populated — caller
 * decides whether to fall back to env vars or refuse the event.
 */
async function loadTenantCreds(
  tenantId: string,
  mode: "test" | "live",
): Promise<TenantCreds | null> {
  if (!SERVICE_ROLE) return null;
  const admin = createClient(SUPABASE_URL, SERVICE_ROLE, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
  const { data, error } = await admin
    .rpc("tenant_providers_decrypt_for_webhook", {
      p_tenant_id: tenantId,
      p_provider: "stripe",
      p_mode: mode,
    })
    .maybeSingle<{ secret_key: string | null; webhook_secret: string | null; key_id: string | null; credential: string | null }>();
  if (error) {
    console.error(
      `[stripe-webhook] tenant_providers_decrypt_for_webhook failed (tenant=${tenantId}, mode=${mode}): ${error.message}`,
    );
    return null;
  }
  if (!data?.secret_key || !data?.webhook_secret) return null;
  return { secretKey: data.secret_key, webhookSecret: data.webhook_secret };
}

// Events the switch acts on — only these need an app; the rest are acked without a Stripe lookup.
const ATTRIBUTED_EVENTS = new Set([
  "checkout.session.completed",
  "checkout.session.async_payment_succeeded",
  "customer.subscription.updated",
  "customer.subscription.deleted",
  "invoice.paid",
  "invoice.payment_failed",
  "charge.refunded",
  "charge.dispute.created",
  "charge.dispute.closed",
  "checkout.session.expired",
  "checkout.session.async_payment_failed",
]);

serve(withWebhookRateLimit({ bucket: "webhook:stripe" }, async (req) => {
  const signature = req.headers.get("stripe-signature");
  if (!signature) {
    return new Response("Missing stripe-signature", { status: 400 });
  }

  // A per-tenant URL picks the credential pair and wins attribution; the account-level URL (one Stripe
  // account shared by several apps) leaves it null and the event names its app below.
  const pathTenantId: string | null = tenantIdFromPath(req.url, "stripe-webhook");

  const body = await req.text();

  // Determine mode from the unverified payload first so we know which
  // credential pair to fetch. We never act on the parsed body before
  // signature verification — only use it to pick the right key.
  let parsedBody: { livemode?: boolean; type?: string };
  try {
    parsedBody = JSON.parse(body);
  } catch {
    return new Response("Invalid JSON body", { status: 400 });
  }
  const isLive = parsedBody.livemode === true;
  const stripeMode: "test" | "live" = isLive ? "live" : "test";

  // Resolve credentials — tenant DB first, env fallback.
  let secretKey = "";
  let webhookSecret = "";
  if (pathTenantId) {
    const creds = await loadTenantCreds(pathTenantId, stripeMode);
    if (creds) {
      secretKey = creds.secretKey;
      webhookSecret = creds.webhookSecret;
    }
  }
  if (!secretKey || !webhookSecret) {
    secretKey = isLive ? envLiveSecretKey || envTestSecretKey : envTestSecretKey || envLiveSecretKey;
    webhookSecret = isLive ? envLiveWebhookSecret : envTestWebhookSecret;
  }

  if (!webhookSecret) {
    console.error(
      `[stripe-webhook] No ${stripeMode} webhook secret available (tenant=${pathTenantId ?? "self-hosted"}). Paste fresh whsec_ via dashboard → /providers/stripe → Update keys.`,
    );
    return new Response(
      `No ${stripeMode} webhook secret configured for tenant ${pathTenantId ?? "self-hosted"}`,
      { status: 500 },
    );
  }
  if (!secretKey) {
    console.error(
      `[stripe-webhook] No ${stripeMode} secret key available (tenant=${pathTenantId ?? "self-hosted"}).`,
    );
    return new Response(
      `No ${stripeMode} secret key configured for tenant ${pathTenantId ?? "self-hosted"}`,
      { status: 500 },
    );
  }

  let stripeClient = new Stripe(secretKey, {
    apiVersion: "2023-10-16",
    httpClient: Stripe.createFetchHttpClient(),
  });

  let event: Stripe.Event;
  try {
    event = await stripeClient.webhooks.constructEventAsync(body, signature, webhookSecret);
  } catch (err) {
    console.error(
      `[stripe-webhook] signature verification failed (mode=${stripeMode}, tenant=${pathTenantId ?? "self-hosted"}): ${(err as Error).message}`,
    );
    // Untrusted payload: nothing changes, but a real attempt it names records the refusal.
    const claimed = SESSION_EVENTS.has(String(parsedBody.type))
      ? resolveAttemptIdFromStripe((parsedBody as { data?: { object?: unknown } }).data?.object)
      : null;
    if (claimed && SERVICE_ROLE) {
      const admin = createClient(SUPABASE_URL, SERVICE_ROLE, { auth: { persistSession: false, autoRefreshToken: false } });
      await attemptBestEffort(`stripe signature ${claimed}`, () =>
        noteWebhookSignatureFailure(admin, claimed, "stripe", (err as Error).message));
    }
    return new Response(`Webhook Error: ${(err as Error).message}`, { status: 400 });
  }

  console.log(
    `[stripe-webhook] event=${event.type} mode=${stripeMode} tenant=${pathTenantId ?? "self-hosted"}`,
  );

  // Service-role client for any RPCs that need to write outside RLS. We only
  // build it once verification succeeds so unverified payloads can't drive
  // arbitrary RPC calls.
  const supabase = SERVICE_ROLE
    ? createClient(SUPABASE_URL, SERVICE_ROLE, {
        auth: { persistSession: false, autoRefreshToken: false },
      })
    : null;

  let tenantId: string | null = pathTenantId;
  // The SDK's purchase attempt this event answers (Checkout Session events only; renewals are not attempts).
  const attemptId = SESSION_EVENTS.has(event.type) ? resolveAttemptIdFromStripe(event.data.object) : null;
  const paidAt = new Date(event.created * 1000).toISOString();
  try {
    if (ATTRIBUTED_EVENTS.has(event.type)) tenantId ??= await stripeEventTenant(event.data.object, stripeClient);
    // Event-attributed app: call Stripe with THAT app's stored key, not the deployment env fallback (which may
    // hold another account's key — test mode did, so every test checkout 500'd on "No such subscription").
    if (tenantId && !pathTenantId) {
      const appCreds = await loadTenantCreds(tenantId, stripeMode);
      if (appCreds) stripeClient = new Stripe(appCreds.secretKey, { apiVersion: "2023-10-16", httpClient: Stripe.createFetchHttpClient() });
    }

    switch (event.type) {
      case "checkout.session.completed": {
        const session = event.data.object as Stripe.Checkout.Session;
        // The provider answered: settled now, or (async methods) once async_payment_succeeded arrives.
        if (attemptId && supabase && sessionSettled(session)) {
          await attemptBestEffort(`stripe provider_result ${attemptId}`, () =>
            transitionAttempt(supabase, attemptId, "provider_result", {
              paid_at: paidAt,
              provider_subscription_id: (session.subscription as string | null) ?? (session.payment_intent as string | null) ?? null,
            }));
        }
        let email =
          session.customer_email || (session as any).customer_details?.email;
        if (!email && session.customer) {
          const customer = await stripeClient.customers.retrieve(
            session.customer as string,
          );
          email = (customer as any).email;
        }

        // A buyer-entered code (checkout-initiate `coupon_code`): counted once per session, on settlement.
        if (supabase && sessionSettled(session)) {
          await recordPaidCoupon(supabase, {
            tenantId,
            couponId: session.metadata?.paycraft_coupon_id,
            email: email ?? null,
            sku: session.metadata?.plan_id ?? null,
            mode: stripeMode,
            ref: `stripe:${session.id}`,
          });
        }

        if (session.mode === "subscription" && email) {
          const sub = await stripeClient.subscriptions.retrieve(
            session.subscription as string,
          );
          if (supabase) {
            await maybeIncrementCouponRedemption(supabase, sub);
          }
          // Stripe `status === "trialing"` when the subscription is in its trial window.
          // `trial_start` / `trial_end` are unix seconds on the Subscription object.
          const status = sub.status === "trialing" ? "trialing" : "active";
          // No plan_id metadata (e.g. a Payment Link made in the Stripe dashboard): name the plan by the
          // catalogue SKU that owns the price, never the raw price id — grants and plan changes key on SKU.
          const priceId = sub.items.data[0]?.price?.id ?? null;
          let catalogueSku: string | null = null;
          if (!session.metadata?.plan_id && !sub.items.data[0]?.price?.metadata?.plan_id && supabase && tenantId) {
            const { data: products } = await supabase.from("tenant_products").select("sku, stripe_price_id_by_currency, stripe_price_id_by_currency_test").eq("tenant_id", tenantId);
            catalogueSku = skuForStripePrice((products ?? []) as StripePricedProduct[], priceId);
          }
          await handleSubscriptionEvent({
            email,
            provider: "stripe",
            country: (session as any).customer_details?.address?.country ?? null,
            customerId: session.customer as string,
            subscriptionId: session.subscription as string,
            plan:
              session.metadata?.plan_id ||
              sub.items.data[0]?.price?.metadata?.plan_id ||
              catalogueSku ||
              priceId ||
              "unknown",
            status,
            mode: stripeMode,
            periodStart: subscriptionPeriod(sub).start,
            periodEnd: subscriptionPeriod(sub).end,
            cancelAtPeriodEnd: sub.cancel_at_period_end,
            trialStart: sub.trial_start ? new Date(sub.trial_start * 1000) : null,
            trialEnd: sub.trial_end ? new Date(sub.trial_end * 1000) : null,
            tenantId,
            eventType: event.type,
            attemptId,
          });
        } else if (session.mode === "payment" && email) {
          // One-time / lifetime purchase (Product.Lifetime, tenant_products
          // type="lifetime"). Stripe emits NO Subscription object for a
          // payment-mode checkout, so `session.subscription` is null and the
          // subscription-only branch above skipped it entirely — a lifetime
          // buyer got no entitlement row and therefore no access.
          //
          // We synthesize an entitlement row that grants lifetime access,
          // mirroring the server-side precedent in
          // upi_payment_intent_mark_paid (migration 062): a "lifetime" product
          // gets `current_period_end = NOW() + INTERVAL '100 years'` with
          // status "active". `is_premium` (migration 016) gates purely on
          // `status IN ('active','trialing') AND current_period_end > now()`,
          // so a far-future period end reads as never-expiring — there is no
          // NULL-means-forever path in the RPC, hence the explicit far date.
          //
          // Idempotency: the same shared upsert path is reused. The row is
          // keyed by email (or tenant+email), so a webhook re-delivery just
          // re-upserts the identical row.

          // Guard against async payment methods (e.g. some bank debits) whose
          // session completes before funds settle. For those Stripe fires
          // `checkout.session.async_payment_succeeded` once paid; we only grant
          // on a settled payment. Synchronous card checkouts arrive "paid", and a
          // fully-discounted (100%-off coupon) checkout settles immediately as
          // "no_payment_required" — both are settled and must grant now, since
          // `async_payment_succeeded` never fires for them. Only a genuinely
          // "unpaid" async session should wait for settlement.
          if (
            session.payment_status &&
            session.payment_status !== "paid" &&
            session.payment_status !== "no_payment_required"
          ) {
            console.log(
              `[stripe-webhook] payment-mode session ${session.id} not yet paid (payment_status=${session.payment_status}); awaiting settlement`,
            );
            break;
          }

          // CONSUMABLE / one-time packs are credited to a BALANCE, not granted as access. Without
          // this branch a coin pack bought on Stripe synthesized the lifetime-entitlement row
          // below — handing the buyer permanent premium instead of the currency they paid for,
          // and still leaving their balance at zero. Routed by the CATALOGUE's type, so the
          // decision cannot drift from what the product actually is.
          const consumableSku = session.metadata?.plan_id || null;
          const consumable = await handleConsumablePurchase({
            tenantId,
            email,
            sku: consumableSku,
            stableTxnId: (session.payment_intent as string) || `cs-${session.id}`,
            provider: "stripe",
            eventType: event.type,
            mode: stripeMode,
          });
          if (consumable.granted) {
            console.log(
              `[stripe-webhook] granted ${consumable.quantity} of ${consumableSku} to ${email} (balance ${consumable.balance})`,
            );
            // A pack credits a balance, not an entitlement record — the credit IS the grant.
            if (attemptId && supabase) {
              await attemptBestEffort(`stripe consumable grant ${attemptId}`, () => closeAsGranted(supabase, attemptId));
            }
            break;
          }
          // Not a consumable → fall through to the lifetime path. Anything else is logged with the
          // reason: the buyer HAS been charged, so a refusal must never be silent.
          if (consumable.reason && !consumable.reason.includes("not in this tenant's catalogue") &&
              !consumable.reason.includes("not a consumable")) {
            console.error(
              `[stripe-webhook] consumable grant refused for ${consumableSku}: ${consumable.reason}`,
            );
          }

          // ~100 years out — mirrors the SQL `NOW() + INTERVAL '100 years'`.
          const lifetimePeriodEnd = new Date(
            Date.now() + 100 * 365 * 24 * 60 * 60 * 1000,
          );
          // No Subscription object → key the entitlement on the PaymentIntent
          // (unique per checkout), falling back to the Checkout Session id.
          const oneTimeId =
            (session.payment_intent as string) || `cs-${session.id}`;

          await handleSubscriptionEvent({
            email,
            provider: "stripe",
            customerId: (session.customer as string) || null,
            subscriptionId: oneTimeId,
            plan: session.metadata?.plan_id || "lifetime",
            status: "active",
            mode: stripeMode,
            periodStart: new Date(),
            periodEnd: lifetimePeriodEnd,
            cancelAtPeriodEnd: false,
            trialStart: null,
            trialEnd: null,
            tenantId,
            eventType: event.type,
            attemptId,
          });
        }
        break;
      }

      case "checkout.session.async_payment_succeeded": {
        // Async payment methods (e.g. certain bank debits) settle after the
        // initial `checkout.session.completed`. This event confirms funds
        // received. Only payment-mode (one-time/lifetime) sessions need
        // handling here — subscription-mode async settlement drives entitlement
        // via `invoice.paid` / `customer.subscription.updated` already.
        const session = event.data.object as Stripe.Checkout.Session;
        if (session.mode !== "payment") break;
        if (attemptId && supabase) {
          await attemptBestEffort(`stripe provider_result ${attemptId}`, () =>
            transitionAttempt(supabase, attemptId, "provider_result", {
              paid_at: paidAt,
              provider_subscription_id: (session.payment_intent as string | null) ?? null,
            }));
        }

        let email =
          session.customer_email || (session as any).customer_details?.email;
        if (!email && session.customer) {
          const customer = await stripeClient.customers.retrieve(
            session.customer as string,
          );
          email = (customer as any).email;
        }
        if (!email) break;

        const lifetimePeriodEnd = new Date(
          Date.now() + 100 * 365 * 24 * 60 * 60 * 1000,
        );
        const oneTimeId =
          (session.payment_intent as string) || `cs-${session.id}`;

        await handleSubscriptionEvent({
          email,
          provider: "stripe",
          customerId: (session.customer as string) || null,
          subscriptionId: oneTimeId,
          plan: session.metadata?.plan_id || "lifetime",
          status: "active",
          mode: stripeMode,
          periodStart: new Date(),
          periodEnd: lifetimePeriodEnd,
          cancelAtPeriodEnd: false,
          trialStart: null,
          trialEnd: null,
          tenantId,
          eventType: event.type,
          attemptId,
        });
        break;
      }

      case "customer.subscription.updated":
      case "customer.subscription.deleted": {
        const sub = event.data.object as Stripe.Subscription;
        await handleSubscriptionEvent({
          email: null,
          provider: "stripe",
          customerId: null,
          subscriptionId: sub.id,
          plan: null,
          status: sub.status as any,
          mode: stripeMode,
          periodStart: subscriptionPeriod(sub).start,
          periodEnd: subscriptionPeriod(sub).end,
          cancelAtPeriodEnd: sub.cancel_at_period_end,
          trialStart: sub.trial_start ? new Date(sub.trial_start * 1000) : null,
          trialEnd: sub.trial_end ? new Date(sub.trial_end * 1000) : null,
          tenantId,
          eventType: event.type,
        });
        // 233: the provider ended a subscription with an open billing issue (its own dunning gave up, or our
        // cancel landed) — close the issue and tell the subscriber they are on Free.
        if (event.type === "customer.subscription.deleted" && supabase) {
          await attemptBestEffort(`billing issue ended ${sub.id}`, () =>
            onSubscriptionEnded(supabaseIssueStore(supabase), "stripe", sub.id, { sendEmail }));
        }
        break;
      }

      case "invoice.paid": {
        const invoice = event.data.object as Stripe.Invoice;
        const invoiceSubId = invoiceSubscriptionId(invoice);
        if (invoiceSubId) {
          await handleSubscriptionEvent({
            email: null,
            provider: "stripe",
            customerId: null,
            subscriptionId: invoiceSubId,
            plan: null,
            status: "active",
            mode: stripeMode,
            periodStart: null,
            periodEnd: null,
            cancelAtPeriodEnd: false,
            tenantId,
            eventType: event.type,
          });
          // 233: a retry paid — the billing issue is recovered; the app shows Pro again on its next sync.
          if (supabase) {
            await attemptBestEffort(`billing issue recovered ${invoiceSubId}`, () =>
              onPaymentRecovered(supabaseIssueStore(supabase), "stripe", invoiceSubId));
          }
        }
        break;
      }

      case "invoice.payment_failed": {
        // 233: a renewal / trial-conversion charge failed. Access is already removed by the `past_due`
        // subscription.updated that Stripe sends alongside; this is where the SUBSCRIBER is told, the owner is
        // alerted, and (window 0) the subscription is cancelled at once. Everything is best-effort: a notification
        // problem must never make Stripe retry the webhook.
        const invoice = event.data.object as Stripe.Invoice;
        const failedSubId = invoiceSubscriptionId(invoice);
        if (failedSubId && tenantId && supabase) {
          const { data: row } = await supabase.from("subscriptions").select("email, plan")
            .eq("provider_subscription_id", failedSubId).eq("tenant_id", tenantId).maybeSingle();
          const stripeForTenant = stripeClient;
          await attemptBestEffort(`billing issue opened ${failedSubId}`, () =>
            onPaymentFailed(supabaseIssueStore(supabase), {
              tenantId: tenantId!,
              provider: "stripe",
              subscriptionId: failedSubId,
              email: invoice.customer_email ?? (row?.email as string | null) ?? null,
              plan: (row?.plan as string | null) ?? null,
              mode: stripeMode,
              hostedInvoiceUrl: invoice.hosted_invoice_url ?? null,
            }, {
              sendEmail,
              alertOwner: (a) => deliverAlert(supabase, { tenantId: a.tenantId, kind: "billing_issue", severity: "critical", dedupeKey: a.dedupeKey, title: a.title, body: a.body, payload: a.payload }),
              // stripeClient already holds THIS app's key (resolved above). Immediate cancel: the period was never paid.
              cancelAtProvider: async (issue) => {
                try { await stripeForTenant.subscriptions.cancel(issue.provider_subscription_id); return true; } catch (e) {
                  const code = (e as { statusCode?: number }).statusCode;
                  if (code === 404) return true; // already gone
                  console.error(`[stripe-webhook] cancel ${issue.provider_subscription_id} failed: ${(e as Error).message}`); return false;
                }
              },
            }));
        }
        break;
      }

      case "charge.refunded": {
        // M3 refund-parity policy (the same one every other PSP follows via refund.ts): RECORD + ALERT
        // the owner, but do NOT auto-cancel the subscription. A refund — even a full one — is not a
        // cancellation; the real cancel arrives on `customer.subscription.deleted`. Stripe used to be
        // the lone provider that silently revoked here with no alert (the inverse of the chosen policy).
        const charge = event.data.object as Stripe.Charge;
        const isFullRefund =
          charge.refunded === true && charge.amount_refunded >= charge.amount;

        let subscriptionId: string | null = null;
        if (charge.invoice) {
          const invoice = await stripeClient.invoices.retrieve(
            charge.invoice as string,
          );
          subscriptionId = invoiceSubscriptionId(invoice);
        }

        // A refunded PACK gives its units back, in proportion to the money refunded so far (no-op for
        // anything else). Thrown on failure so Stripe redelivers: the buyer has their money back.
        if (tenantId && typeof charge.payment_intent === "string") {
          const reversed = await handleConsumableRefund({
            tenantId, provider: "stripe", stableTxnId: charge.payment_intent,
            refundedMinor: charge.amount_refunded, totalMinor: charge.amount,
          });
          if (reversed > 0) console.log(`[stripe-webhook] took back ${reversed} unit(s) credited by ${charge.payment_intent}`);
        }

        if (supabase && tenantId) {
          await attemptBestEffort(`stripe refund alert ${charge.id}`, () =>
            deliverAlert(supabase, refundAlertDraft({
              provider: "stripe",
              tenantId,
              subscriptionRef: subscriptionId,
              paymentRef: charge.id,
              amountMinor: charge.amount_refunded,
              currency: charge.currency,
              isFull: isFullRefund,
              mode: stripeMode,
            })));
        }
        break;
      }

      case "charge.dispute.created": {
        // A chargeback — funds clawed back, response deadline running. More urgent than a refund and
        // previously unhandled entirely. Alert critical; do not auto-revoke (a dispute can be won).
        const dispute = event.data.object as Stripe.Dispute;
        // The bank has pulled the money back: a PACK's units are held until the dispute is decided.
        if (tenantId && typeof dispute.payment_intent === "string") {
          const held = await handleConsumableDispute({
            tenantId, provider: "stripe", stableTxnId: dispute.payment_intent, disputeId: dispute.id, outcome: "opened",
          });
          if (held > 0) console.log(`[stripe-webhook] dispute ${dispute.id} holds ${held} unit(s)`);
        }
        if (supabase && tenantId) {
          await attemptBestEffort(`stripe dispute alert ${dispute.id}`, () =>
            deliverAlert(supabase, chargebackAlertDraft({
              provider: "stripe",
              tenantId,
              paymentRef: (dispute.charge as string | null) ?? dispute.id,
              amountMinor: dispute.amount,
              currency: dispute.currency,
              disputeStatus: dispute.status,
              respondBy: dispute.evidence_details?.due_by
                ? new Date(dispute.evidence_details.due_by * 1000)
                : null,
              mode: stripeMode,
            })));
        }
        break;
      }

      case "charge.dispute.closed": {
        // Decided. Won: the money stayed, so the units the dispute held go back. Lost: they stay gone.
        const dispute = event.data.object as Stripe.Dispute;
        if (tenantId && dispute.status === "won") {
          const restored = await handleConsumableDispute({
            tenantId, provider: "stripe", stableTxnId: null, disputeId: dispute.id, outcome: "won",
          });
          if (restored > 0) console.log(`[stripe-webhook] dispute ${dispute.id} won: ${restored} unit(s) returned`);
        }
        break;
      }

      // Tried and did not finish → the merchant's customer list (checkout_attempts, migration 186).
      // A declined card does not end a Checkout session; it expires 24 h later, so "abandoned" covers both.
      case "checkout.session.expired":
      case "checkout.session.async_payment_failed": {
        const outcome = event.type === "checkout.session.expired" ? "abandoned" : "payment_failed";
        const row = attemptFromSession(event.data.object, outcome, tenantId);
        if (row && supabase) await recordAttempt(supabase, row, { attemptId });
        else if (attemptId && supabase) {
          // No email to list the buyer by, but the attempt itself still ends here.
          await attemptBestEffort(`stripe ${outcome} ${attemptId}`, () =>
            recordProviderOutcome(supabase, attemptId, outcome, { stage: "provider", error_class: `stripe_${outcome}` }));
        }
        break;
      }

      default: {
        // Stripe forwards every account event (product.created, plan.created,
        // price.created, payment_link.created, etc) when the CLI tunnel runs
        // with no event-type filter. Ack them explicitly so Stripe stops
        // retrying — otherwise the CLI fills the terminal with 500s for
        // events we never intended to handle.
        return new Response(
          JSON.stringify({ received: true, ignored: true, event_type: event.type }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
    }
  } catch (err) {
    console.error(
      `[stripe-webhook] processing error (event=${event.type}):`,
      err,
    );
    // Stripe retries a 500; until a retry lands, the attempt reads failed at the webhook (a later grant
    // still closes it — failed → granted is a legal late edge).
    if (attemptId && supabase) {
      await attemptBestEffort(`stripe webhook failure ${attemptId}`, () =>
        closeAsFailed(supabase, attemptId, {
          stage: "webhook",
          error_class: "stripe_webhook",
          error_code: "processing_error",
          error_message: (err as Error).message,
        }));
    }
    return new Response(`Processing Error: ${(err as Error).message}`, {
      status: 500,
    });
  }

  return new Response(JSON.stringify({ received: true }), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}));

/**
 * Pull the coupon id off a Stripe Subscription (either the legacy `discount`
 * single-coupon field or the newer `discounts[]` array) and bump the matching
 * row in `tenant_coupons`. No-op when the subscription was checked out
 * without any coupon. Safe to call from any event handler — duplicate
 * increments are acceptable for this counter.
 */
async function maybeIncrementCouponRedemption(
  // SupabaseClient, not ReturnType<typeof createClient>: the bare return type carries an EMPTY
  // schema, which types every rpc() argument object as `undefined` and makes a correct call a
  // compile error. The explicit client type is what the rest of the edge functions use.
  supabase: SupabaseClient,
  sub: Stripe.Subscription,
): Promise<void> {
  const legacyCouponId = (sub as any).discount?.coupon?.id as string | undefined;
  const arrayCouponId = ((sub as any).discounts as any[] | undefined)
    ?.map((d) => d?.coupon?.id)
    .find((id) => typeof id === "string") as string | undefined;
  const couponId = legacyCouponId ?? arrayCouponId;
  if (!couponId) return;
  try {
    await supabase.rpc("tenant_coupons_increment_redeemed", {
      p_stripe_coupon_id: couponId,
    });
  } catch (e: any) {
    console.warn("[stripe-webhook] increment_redeemed failed:", e?.message);
  }
}
