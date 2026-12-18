import { serve } from "https://deno.land/std@0.177.0/http/server.ts";
import { withWebhookRateLimit } from "../_shared/webhook-rate-limit.ts";
import { tenantIdFromPath } from "../_shared/webhook-path.ts";
import { handleSubscriptionEvent } from "../_shared/subscription-handler.ts";
import { supabaseAdmin } from "../_shared/supabase-admin.ts";
import { deliverAlert } from "../_shared/alert-channels.ts";
import { refundAlertDraft } from "../_shared/refund.ts";

/**
 * PayPal Webhook Handler.
 *
 * PayPal sends subscription events via IPN/Webhooks.
 * Signature verification uses PayPal's verify-webhook-signature API.
 *
 * Events handled:
 *   - BILLING.SUBSCRIPTION.ACTIVATED → active
 *   - BILLING.SUBSCRIPTION.UPDATED → active
 *   - BILLING.SUBSCRIPTION.CANCELLED → canceled
 *   - BILLING.SUBSCRIPTION.SUSPENDED → past_due
 *   - BILLING.SUBSCRIPTION.EXPIRED → canceled
 */

const webhookId = Deno.env.get("PAYPAL_WEBHOOK_ID") || "";
const clientId = Deno.env.get("PAYPAL_CLIENT_ID") || "";
const clientSecret = Deno.env.get("PAYPAL_CLIENT_SECRET") || "";
const isSandbox = Deno.env.get("PAYPAL_SANDBOX") === "true";
const baseUrl = isSandbox ? "https://api-m.sandbox.paypal.com" : "https://api-m.paypal.com";

serve(withWebhookRateLimit({ bucket: "webhook:paypal" }, async (req) => {
  const tenantId: string | null = tenantIdFromPath(req.url, "paypal-webhook");

  const body = await req.text();
  let event: any;
  try {
    event = JSON.parse(body);
  } catch {
    return new Response("Invalid JSON", { status: 400 });
  }

  // Verify webhook signature via PayPal API — FAIL CLOSED: unset config → 500,
  // any verify failure/exception → 401 (never fall through to processing).
  if (!webhookId || !clientId || !clientSecret) return new Response("Webhook verification not configured", { status: 500 });
  // Hoisted so the PAYMENT.SALE.COMPLETED handler (M2) can reuse the token to fetch the subscription.
  let accessToken: string | null = null;
  {
    try {
      const authRes = await fetch(`${baseUrl}/v1/oauth2/token`, {
        method: "POST",
        headers: {
          Authorization: `Basic ${btoa(`${clientId}:${clientSecret}`)}`,
          "Content-Type": "application/x-www-form-urlencoded",
        },
        body: "grant_type=client_credentials",
      });
      const { access_token } = await authRes.json();
      accessToken = access_token;

      const verifyRes = await fetch(`${baseUrl}/v1/notifications/verify-webhook-signature`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${access_token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          auth_algo: req.headers.get("paypal-auth-algo"),
          cert_url: req.headers.get("paypal-cert-url"),
          transmission_id: req.headers.get("paypal-transmission-id"),
          transmission_sig: req.headers.get("paypal-transmission-sig"),
          transmission_time: req.headers.get("paypal-transmission-time"),
          webhook_id: webhookId,
          webhook_event: event,
        }),
      });
      const { verification_status } = await verifyRes.json();
      if (verification_status !== "SUCCESS") {
        console.error("PayPal signature verification failed");
        return new Response("Invalid signature", { status: 401 });
      }
    } catch (err: any) {
      console.error("PayPal verification error:", err.message);
      return new Response("Signature verification error", { status: 401 });
    }
  }

  const eventType = event.event_type;
  const resource = event.resource;
  const mode: "test" | "live" = isSandbox ? "test" : "live";

  console.log(`PayPal event: ${eventType} | tenant=${tenantId || "self-hosted"}`);

  try {
    const statusMap: Record<string, string> = {
      "BILLING.SUBSCRIPTION.ACTIVATED": "active",
      "BILLING.SUBSCRIPTION.UPDATED": "active",
      "BILLING.SUBSCRIPTION.CANCELLED": "canceled",
      "BILLING.SUBSCRIPTION.SUSPENDED": "past_due",
      "BILLING.SUBSCRIPTION.EXPIRED": "canceled",
    };

    const status = statusMap[eventType];
    if (status && resource?.id) {
      await handleSubscriptionEvent({
        email: resource.subscriber?.email_address || null,
        provider: "paypal",
        customerId: resource.subscriber?.payer_id || null,
        subscriptionId: resource.id,
        plan: resource.plan_id || "unknown",
        status,
        mode,
        periodStart: resource.billing_info?.last_payment?.time ? new Date(resource.billing_info.last_payment.time) : null,
        periodEnd: resource.billing_info?.next_billing_time ? new Date(resource.billing_info.next_billing_time) : null,
        cancelAtPeriodEnd: eventType === "BILLING.SUBSCRIPTION.CANCELLED",
        tenantId,
        eventType,
      });
    } else if (eventType === "PAYMENT.SALE.COMPLETED" && resource?.billing_agreement_id) {
      // M2: PayPal delivers each recurring charge as PAYMENT.SALE.COMPLETED. It carries the
      // subscription id (billing_agreement_id) but NOT the next billing date, so the period was never
      // advanced and the subscriber dropped to Free at the first renewal. The Sale object has no future
      // date (verified against PayPal's v1 Sale schema), so fetch the subscription for its new
      // next_billing_time and re-assert active. This also fires for the first payment, which is
      // harmless — it re-writes the same period BILLING.SUBSCRIPTION.ACTIVATED already set.
      const subId = resource.billing_agreement_id as string;
      const subRes = await fetch(`${baseUrl}/v1/billing/subscriptions/${subId}`, {
        headers: { Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json" },
      });
      // A transient fetch failure throws → 500 → PayPal retries the webhook, so a renewal is never
      // silently lost.
      if (!subRes.ok) throw new Error(`PayPal subscription fetch failed: ${subRes.status}`);
      const s = await subRes.json();
      await handleSubscriptionEvent({
        email: s.subscriber?.email_address || null,
        provider: "paypal",
        customerId: s.subscriber?.payer_id || null,
        subscriptionId: subId,
        plan: s.plan_id || "unknown",
        status: "active",
        mode,
        periodStart: s.billing_info?.last_payment?.time ? new Date(s.billing_info.last_payment.time) : null,
        periodEnd: s.billing_info?.next_billing_time ? new Date(s.billing_info.next_billing_time) : null,
        cancelAtPeriodEnd: false,
        tenantId,
        eventType,
      });
    } else if (eventType === "PAYMENT.SALE.REFUNDED") {
      // M3 (refund visibility): alert the owner; do not auto-revoke (operator policy). PayPal amounts
      // are major-unit decimal strings, so convert to minor for the shared formatter.
      const total = resource?.amount?.total ? Math.round(parseFloat(resource.amount.total) * 100) : null;
      await deliverAlert(supabaseAdmin, refundAlertDraft({
        provider: "paypal",
        tenantId,
        paymentRef: resource?.sale_id ?? resource?.id ?? null,
        amountMinor: Number.isFinite(total) ? total : null,
        currency: resource?.amount?.currency ?? null,
        mode,
      })).catch((e) => console.warn(`[paypal-webhook] refund alert failed: ${(e as Error).message}`));
    }
  } catch (err: any) {
    console.error("PayPal webhook error:", err);
    return new Response(`Error: ${err.message}`, { status: 500 });
  }

  return new Response(JSON.stringify({ received: true }), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}));
