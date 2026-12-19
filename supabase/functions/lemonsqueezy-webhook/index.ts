import { serve } from "https://deno.land/std@0.177.0/http/server.ts";
import { withWebhookRateLimit } from "../_shared/webhook-rate-limit.ts";
import { tenantIdFromPath } from "../_shared/webhook-path.ts";
import { handleSubscriptionEvent } from "../_shared/subscription-handler.ts";
import { supabaseAdmin } from "../_shared/supabase-admin.ts";
import { deliverAlert } from "../_shared/alert-channels.ts";
import { refundAlertDraft } from "../_shared/refund.ts";

/**
 * LemonSqueezy Webhook Handler.
 *
 * LemonSqueezy signs webhooks with HMAC-SHA256 in `X-Signature` header.
 *
 * Events handled:
 *   - subscription_created → active
 *   - subscription_updated → active/past_due/canceled
 *   - subscription_cancelled → canceled
 *   - subscription_expired → canceled
 */

const signingSecret = Deno.env.get("LEMONSQUEEZY_WEBHOOK_SECRET") || "";

serve(withWebhookRateLimit({ bucket: "webhook:lemonsqueezy" }, async (req) => {
  const tenantId: string | null = tenantIdFromPath(req.url, "lemonsqueezy-webhook");

  const body = await req.text();

  // Verify HMAC signature — FAIL CLOSED: unset secret or missing/wrong sig rejected.
  if (!signingSecret) return new Response("Webhook secret not configured", { status: 500 });
  {
    const signature = req.headers.get("x-signature") || "";
    const key = new TextEncoder().encode(signingSecret);
    const data = new TextEncoder().encode(body);
    const cryptoKey = await crypto.subtle.importKey("raw", key, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    const sig = await crypto.subtle.sign("HMAC", cryptoKey, data);
    const expected = Array.from(new Uint8Array(sig)).map(b => b.toString(16).padStart(2, "0")).join("");
    if (expected !== signature) {
      console.error("LemonSqueezy signature mismatch");
      return new Response("Invalid signature", { status: 401 });
    }
  }

  let event: any;
  try {
    event = JSON.parse(body);
  } catch {
    return new Response("Invalid JSON", { status: 400 });
  }

  const eventName = event.meta?.event_name;
  const attrs = event.data?.attributes;
  const mode: "test" | "live" = attrs?.test_mode ? "test" : "live";

  console.log(`LemonSqueezy event: ${eventName} | tenant=${tenantId || "self-hosted"}`);

  try {
    const statusMap: Record<string, string> = {
      subscription_created: "active",
      subscription_updated: attrs?.status === "past_due" ? "past_due" : attrs?.status === "cancelled" ? "canceled" : "active",
      subscription_cancelled: "canceled",
      subscription_expired: "canceled",
    };

    // M3 (refund visibility): alert the owner on a refund; no auto-revoke (operator policy).
    // `subscription_payment_refunded` is a subscription invoice (carries subscription_id);
    // `order_refunded` is a one-time order. LS amounts are minor units.
    if ((eventName === "subscription_payment_refunded" || eventName === "order_refunded") && attrs) {
      await deliverAlert(supabaseAdmin, refundAlertDraft({
        provider: "lemonsqueezy",
        tenantId,
        subscriptionRef: attrs.subscription_id != null ? String(attrs.subscription_id) : null,
        paymentRef: event.data?.id != null ? String(event.data.id) : null,
        amountMinor: typeof attrs.total === "number" ? attrs.total : null,
        currency: attrs.currency ?? null,
        isFull: attrs.status !== "partial_refund",
        mode,
      })).catch((e) => console.warn(`[lemonsqueezy-webhook] refund alert failed: ${(e as Error).message}`));
    }

    const status = statusMap[eventName];
    if (status && attrs) {
      await handleSubscriptionEvent({
        email: attrs.user_email || null,
        provider: "lemonsqueezy",
        customerId: attrs.customer_id?.toString() || null,
        subscriptionId: event.data.id?.toString() || attrs.order_id?.toString(),
        plan: attrs.variant_id?.toString() || attrs.product_id?.toString() || "unknown",
        status,
        mode,
        // B2 fix: LemonSqueezy `renews_at` is the NEXT billing date (the access expiry for an active
        // sub) and `ends_at` is only set once the sub is cancelled (access until that date, else null).
        // The old mapping had them swapped — periodEnd=ends_at was null for every active sub, so active
        // LemonSqueezy subscribers read as not-premium (NULL > now() is false). Access expiry is
        // `ends_at ?? renews_at`: the remaining-access date when cancelled, else the next renewal.
        periodStart: null,
        periodEnd: attrs.ends_at ? new Date(attrs.ends_at) : attrs.renews_at ? new Date(attrs.renews_at) : null,
        cancelAtPeriodEnd: attrs.cancelled === true,
        tenantId,
        eventType: eventName,
      });
    }
  } catch (err: any) {
    console.error("LemonSqueezy webhook error:", err);
    return new Response(`Error: ${err.message}`, { status: 500 });
  }

  return new Response(JSON.stringify({ received: true }), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}));
