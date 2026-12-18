import { serve } from "https://deno.land/std@0.177.0/http/server.ts";
import { withWebhookRateLimit } from "../_shared/webhook-rate-limit.ts";
import { tenantIdFromPath } from "../_shared/webhook-path.ts";
import { handleSubscriptionEvent } from "../_shared/subscription-handler.ts";
import { supabaseAdmin } from "../_shared/supabase-admin.ts";
import { deliverAlert } from "../_shared/alert-channels.ts";
import { refundAlertDraft } from "../_shared/refund.ts";

/**
 * Paystack Webhook Handler.
 *
 * Paystack signs webhooks with HMAC-SHA512 in `x-paystack-signature` header.
 *
 * Events handled:
 *   - subscription.create → active
 *   - subscription.not_renew → canceled (cancel at period end)
 *   - subscription.disable → canceled
 *   - charge.success (with plan) → active (renewal)
 *   - invoice.payment_failed → past_due
 */

const secretKey = Deno.env.get("PAYSTACK_SECRET_KEY") || "";

serve(withWebhookRateLimit({ bucket: "webhook:paystack" }, async (req) => {
  const tenantId: string | null = tenantIdFromPath(req.url, "paystack-webhook");

  const body = await req.text();

  // Verify HMAC-SHA512 signature — FAIL CLOSED: an unset secret or a
  // missing/wrong signature (empty header mismatches the computed HMAC) is rejected.
  if (!secretKey) return new Response("Webhook secret not configured", { status: 500 });
  {
    const signature = req.headers.get("x-paystack-signature") || "";
    const key = new TextEncoder().encode(secretKey);
    const data = new TextEncoder().encode(body);
    const cryptoKey = await crypto.subtle.importKey("raw", key, { name: "HMAC", hash: "SHA-512" }, false, ["sign"]);
    const sig = await crypto.subtle.sign("HMAC", cryptoKey, data);
    const expected = Array.from(new Uint8Array(sig)).map(b => b.toString(16).padStart(2, "0")).join("");
    if (expected !== signature) {
      console.error("Paystack signature mismatch");
      return new Response("Invalid signature", { status: 401 });
    }
  }

  let event: any;
  try {
    event = JSON.parse(body);
  } catch {
    return new Response("Invalid JSON", { status: 400 });
  }

  const eventType = event.event;
  const eventData = event.data;
  const mode: "test" | "live" = secretKey.startsWith("sk_test_") ? "test" : "live";

  console.log(`Paystack event: ${eventType} | tenant=${tenantId || "self-hosted"}`);

  try {
    switch (eventType) {
      case "subscription.create": {
        await handleSubscriptionEvent({
          email: eventData.customer?.email || null,
          provider: "paystack",
          customerId: eventData.customer?.customer_code || null,
          subscriptionId: eventData.subscription_code || eventData.id?.toString(),
          plan: eventData.plan?.plan_code || "unknown",
          status: "active",
          mode,
          periodStart: eventData.createdAt ? new Date(eventData.createdAt) : null,
          periodEnd: eventData.next_payment_date ? new Date(eventData.next_payment_date) : null,
          cancelAtPeriodEnd: false,
          tenantId,
          eventType,
        });
        break;
      }
      case "subscription.not_renew": {
        await handleSubscriptionEvent({
          email: null,
          provider: "paystack",
          customerId: null,
          subscriptionId: eventData.subscription_code || eventData.id?.toString(),
          plan: null,
          status: "active",
          mode,
          periodStart: null,
          periodEnd: eventData.cancelledAt ? new Date(eventData.cancelledAt) : null,
          cancelAtPeriodEnd: true,
          tenantId,
          eventType,
        });
        break;
      }
      case "subscription.disable": {
        await handleSubscriptionEvent({
          email: null,
          provider: "paystack",
          customerId: null,
          subscriptionId: eventData.subscription_code || eventData.id?.toString(),
          plan: null,
          status: "canceled",
          mode,
          periodStart: null,
          periodEnd: null,
          cancelAtPeriodEnd: false,
          tenantId,
          eventType,
        });
        break;
      }
      // M1: a subscription RENEWAL is carried by the INVOICE events, not charge.success.
      // charge.success does NOT carry the subscription_code (its `data.plan` is often empty), so the
      // old `charge.success` handler wrote `provider_subscription_id = plan_code` — corrupting the
      // row's identity so renewals never advanced the period AND a later subscription.disable (keyed
      // by subscription_code) matched zero rows, leaving a cancelled subscriber "active" forever.
      // invoice.create is a pre-notice (~3 days ahead, no payment yet); act only on a SUCCESSFUL
      // invoice.update — the final state after the renewal charge — keyed by subscription_code, the
      // same field the invoice.payment_failed case below already uses.
      // ponytail: field paths (data.subscription.subscription_code / .next_payment_date) match the
      // existing invoice.payment_failed handler; confirm once against a test-mode renewal capture.
      case "invoice.update": {
        const invSub = eventData.subscription;
        const paid = eventData.status === "success" || eventData.paid === true;
        if (paid && invSub?.subscription_code) {
          await handleSubscriptionEvent({
            email: eventData.customer?.email || null,
            provider: "paystack",
            customerId: eventData.customer?.customer_code || null,
            subscriptionId: invSub.subscription_code,
            plan: invSub.plan?.plan_code || eventData.plan?.plan_code || "unknown",
            status: "active",
            mode,
            periodStart: null,
            periodEnd: invSub.next_payment_date ? new Date(invSub.next_payment_date) : null,
            cancelAtPeriodEnd: false,
            tenantId,
            eventType,
          });
        }
        break;
      }
      case "refund.processed": {
        // M3 (refund visibility): alert the owner; no auto-revoke (operator policy). Paystack amounts
        // are minor units. `data.transaction` is the original transaction this refund traces back to;
        // mapping it to a subscription needs an API lookup, so the alert carries the transaction ref.
        await deliverAlert(supabaseAdmin, refundAlertDraft({
          provider: "paystack",
          tenantId,
          paymentRef: eventData.transaction != null ? String(eventData.transaction) : null,
          amountMinor: typeof eventData.amount === "number" ? eventData.amount : null,
          currency: eventData.currency ?? null,
          mode,
        })).catch((e) => console.warn(`[paystack-webhook] refund alert failed: ${(e as Error).message}`));
        break;
      }
      case "invoice.payment_failed": {
        await handleSubscriptionEvent({
          email: null,
          provider: "paystack",
          customerId: null,
          subscriptionId: eventData.subscription?.subscription_code || "unknown",
          plan: null,
          status: "past_due",
          mode,
          periodStart: null,
          periodEnd: null,
          cancelAtPeriodEnd: false,
          tenantId,
          eventType,
        });
        break;
      }
    }
  } catch (err: any) {
    console.error("Paystack webhook error:", err);
    return new Response(`Error: ${err.message}`, { status: 500 });
  }

  return new Response(JSON.stringify({ received: true }), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}));
