import { serve } from "https://deno.land/std@0.177.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.106.1?target=deno";
import { withWebhookRateLimit } from "../_shared/webhook-rate-limit.ts";
import { tenantIdFromPath } from "../_shared/webhook-path.ts";
import { handleSubscriptionEvent } from "../_shared/subscription-handler.ts";
import { lifetimePeriodEnd } from "../_shared/subscription-period.ts";
import { deliverAlert } from "../_shared/alert-channels.ts";
import { refundAlertDraft } from "../_shared/refund.ts";

/**
 * Midtrans Webhook (Notification) Handler.
 *
 * Midtrans sends payment notifications to a configured URL.
 * Verification via SHA-512 signature: SHA512(order_id + status_code + gross_amount + server_key).
 *
 * Events handled:
 *   - transaction_status: capture/settlement → active
 *   - transaction_status: cancel/deny/expire → canceled
 *   - transaction_status: pending → pending
 */

const serverKey = Deno.env.get("MIDTRANS_SERVER_KEY") || "";

serve(withWebhookRateLimit({ bucket: "webhook:midtrans" }, async (req) => {
  const tenantId: string | null = tenantIdFromPath(req.url, "midtrans-webhook");

  const body = await req.text();
  let notification: any;
  try {
    notification = JSON.parse(body);
  } catch {
    return new Response("Invalid JSON", { status: 400 });
  }

  // Verify Midtrans signature — FAIL CLOSED: unset secret → 500, missing signature → 401.
  if (!serverKey) return new Response("Webhook secret not configured", { status: 500 });
  if (!notification.signature_key) return new Response("Missing signature", { status: 401 });
  {
    const payload = `${notification.order_id}${notification.status_code}${notification.gross_amount}${serverKey}`;
    const data = new TextEncoder().encode(payload);
    const hash = await crypto.subtle.digest("SHA-512", data);
    const expected = Array.from(new Uint8Array(hash)).map(b => b.toString(16).padStart(2, "0")).join("");
    if (expected !== notification.signature_key) {
      console.error("Midtrans signature mismatch");
      return new Response("Invalid signature", { status: 401 });
    }
  }

  const txStatus = notification.transaction_status;
  const mode: "test" | "live" = Deno.env.get("MIDTRANS_SANDBOX") === "true" ? "test" : "live";

  console.log(`Midtrans event: ${txStatus} | order=${notification.order_id} | tenant=${tenantId || "self-hosted"}`);

  // M3 refund policy: a refund RECORDS + ALERTS the owner but does NOT auto-revoke (the real cancel
  // arrives as cancel/expire). Previously `refund` mapped to `canceled` and silently revoked with no
  // alert. Amount omitted on purpose — Midtrans gross_amount is in the currency's major units (IDR has
  // none), so dividing by 100 would misreport it; the order ref is what the owner traces by.
  if (txStatus === "refund" || txStatus === "partial_refund") {
    const SERVICE_ROLE = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "";
    const SUPABASE_URL = Deno.env.get("SUPABASE_URL") || "";
    if (tenantId && SERVICE_ROLE && SUPABASE_URL) {
      const admin = createClient(SUPABASE_URL, SERVICE_ROLE, { auth: { persistSession: false, autoRefreshToken: false } });
      try {
        await deliverAlert(admin, refundAlertDraft({
          provider: "midtrans",
          tenantId,
          paymentRef: notification.order_id ?? null,
          isFull: txStatus === "refund",
          mode,
        }));
      } catch (err) {
        console.error("Midtrans refund alert failed:", err);
      }
    }
    return new Response(JSON.stringify({ received: true, refund: true }), {
      status: 200, headers: { "Content-Type": "application/json" },
    });
  }

  try {
    const statusMap: Record<string, string> = {
      capture: "active",
      settlement: "active",
      // F7: `pending` is an UNPAID transaction — the funds are not captured. Granting on it is
      // grant-before-payment, which the B1 lifetime period below would make a perpetual false grant.
      // Map it to the canonical `pending` (not entitled) and wait for settlement/capture.
      pending: "pending",
      cancel: "canceled",
      deny: "canceled",
      expire: "canceled",
    };

    const status = statusMap[txStatus];
    if (status) {
      // Midtrans order_id often encodes plan: e.g., "pro_monthly_user123"
      const orderId = notification.order_id || "";
      const planGuess = orderId.split("_").slice(0, -1).join("_") || "unknown";

      await handleSubscriptionEvent({
        email: notification.customer_details?.email || null,
        provider: "midtrans",
        customerId: notification.customer_details?.customer_id || null,
        subscriptionId: orderId,
        plan: planGuess,
        status,
        mode,
        periodStart: notification.transaction_time ? new Date(notification.transaction_time) : null,
        // B1: a settled Midtrans order is a one-time purchase = perpetual access. A null periodEnd
        // read as not-premium and locked the paying buyer out; stamp the lifetime horizon on a grant.
        periodEnd: status === "active" ? lifetimePeriodEnd() : null,
        cancelAtPeriodEnd: false,
        tenantId,
        eventType: `transaction.${txStatus}`,
      });
    }
  } catch (err: any) {
    console.error("Midtrans webhook error:", err);
    return new Response(`Error: ${err.message}`, { status: 500 });
  }

  return new Response(JSON.stringify({ received: true }), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}));
