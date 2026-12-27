import { serve } from "https://deno.land/std@0.177.0/http/server.ts";
import { withWebhookRateLimit } from "../_shared/webhook-rate-limit.ts";
import { tenantIdFromPath } from "../_shared/webhook-path.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.106.1?target=deno";
import { handleConsumablePurchase } from "../_shared/consumable-handler.ts";
import { handleSubscriptionEvent } from "../_shared/subscription-handler.ts";
import { attemptRow, recordAttempt } from "../_shared/checkout-attempts.ts";
import {
  attemptBestEffort,
  closeAsFailed,
  closeAsGranted,
  noteWebhookSignatureFailure,
  resolveAttemptIdFromCashfree,
  transitionAttempt,
} from "../_shared/payment-attempts.ts";

/**
 * Cashfree PG webhook handler.
 *
 * URL paths:
 *   /functions/v1/cashfree-webhook/{tenant_id}   — multi-tenant (preferred)
 *   /functions/v1/cashfree-webhook               — single-tenant fallback
 *
 * Signature verification:
 *   Cashfree signs with HMAC-SHA256 over `timestamp + raw_body`, base64-encoded.
 *   Headers: `x-webhook-signature`, `x-webhook-timestamp`. The secret is the
 *   per-tenant webhook secret stored in tenant_providers.test_webhook_secret_enc
 *   (or live_webhook_secret_enc).
 *
 * Events handled today (PG Payment Links, one-time flow):
 *   PAYMENT_SUCCESS_WEBHOOK   → bump customer's subscription row to active
 *   PAYMENT_FAILED_WEBHOOK    → log + ignore (no row exists yet)
 *   PAYMENT_USER_DROPPED…     → log + ignore
 *
 * Subscription / UPI Autopay events (SUBSCRIPTION_AUTHORIZED_WEBHOOK,
 * SUBSCRIPTION_PAYMENT_SUCCESS_WEBHOOK, SUBSCRIPTION_CANCELLED_WEBHOOK) get
 * an explicit "ignored: not yet implemented" 200 so Cashfree stops retrying
 * — we'll wire those when UPI Autopay setup lands.
 *
 * link_id parsing: PayCraft generates link IDs as `pc-{tenant6}-{product6}-inr`
 * via cashfree-product-sync.ts. We parse those back to identify (tenant,
 * product) for the subscription update.
 *
 * Attempts (migration 210): an order tagged `order_tags.paycraft_attempt_id`
 * carries the SDK's attempt id. PAYMENT_SUCCESS moves that attempt to
 * `provider_result` (paid_at = the event's time) and the grant closes it;
 * PAYMENT_FAILED / USER_DROPPED close it failed / abandoned with Cashfree's
 * error code; a processing error closes it failed at stage `webhook`; a
 * signature failure is noted on its timeline. Best-effort throughout.
 */

const SUPABASE_URL = Deno.env.get("SUPABASE_URL") || "http://kong:8000";
const SERVICE_ROLE = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "";

interface TenantCreds {
  webhookSecret: string;
}

async function loadTenantWebhookSecret(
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
      p_provider: "cashfree",
      p_mode: mode,
    })
    .maybeSingle<{ secret_key: string | null; webhook_secret: string | null; key_id: string | null; credential: string | null }>();
  if (error) {
    console.error(
      `[cashfree-webhook] decrypt failed (tenant=${tenantId}, mode=${mode}): ${error.message}`,
    );
    return null;
  }
  if (!data?.webhook_secret) return null;
  return { webhookSecret: data.webhook_secret };
}

/**
 * Verify Cashfree's signature. The signed string is the literal
 * concatenation `timestamp + raw_body`; HMAC is base64 of the SHA-256 digest.
 */
async function verifyCashfreeSignature(
  rawBody: string,
  timestamp: string,
  receivedSignature: string,
  secret: string,
): Promise<boolean> {
  if (!timestamp || !receivedSignature || !secret) return false;
  const signedData = `${timestamp}${rawBody}`;
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    enc.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sigBuf = await crypto.subtle.sign("HMAC", key, enc.encode(signedData));
  const computed = btoa(
    String.fromCharCode(...new Uint8Array(sigBuf)),
  );
  // Constant-time-ish compare. crypto.subtle doesn't provide a built-in for
  // string equality; for short fixed-length b64 strings the JS == is
  // adequate against timing attacks at the public-internet level.
  return computed === receivedSignature;
}

/**
 * Parse a Cashfree link_id PayCraft generated. Format:
 *   pc-{tenant6}-{product6}-{currency_lower}
 * Returns null when the format doesn't match (third-party link not ours).
 */
function parsePaycraftLinkId(
  linkId: string,
): { tenantPrefix: string; productPrefix: string; currency: string } | null {
  const match = /^pc-([a-f0-9]{6,})-([a-f0-9]{6,})-([a-z]{3})$/.exec(linkId);
  if (!match) return null;
  return {
    tenantPrefix: match[1],
    productPrefix: match[2],
    currency: match[3].toUpperCase(),
  };
}

serve(withWebhookRateLimit({ bucket: "webhook:cashfree" }, async (req) => {
  const tenantId: string | null = tenantIdFromPath(req.url, "cashfree-webhook");

  const timestamp = req.headers.get("x-webhook-timestamp") ?? "";
  const signature = req.headers.get("x-webhook-signature") ?? "";
  const rawBody = await req.text();

  let payload: any;
  try {
    payload = JSON.parse(rawBody);
  } catch {
    return new Response("invalid JSON", { status: 400 });
  }

  // Cashfree doesn't expose livemode on the webhook payload directly. We
  // infer by attempting test secret first; if signature fails, try live.
  // The cost of two HMACs is trivial vs maintaining a per-event mode flag.
  let mode: "test" | "live" = "test";
  let secret = "";

  if (tenantId) {
    const testCreds = await loadTenantWebhookSecret(tenantId, "test");
    if (testCreds?.webhookSecret) {
      const ok = await verifyCashfreeSignature(
        rawBody,
        timestamp,
        signature,
        testCreds.webhookSecret,
      );
      if (ok) {
        secret = testCreds.webhookSecret;
        mode = "test";
      }
    }
    if (!secret) {
      const liveCreds = await loadTenantWebhookSecret(tenantId, "live");
      if (liveCreds?.webhookSecret) {
        const ok = await verifyCashfreeSignature(
          rawBody,
          timestamp,
          signature,
          liveCreds.webhookSecret,
        );
        if (ok) {
          secret = liveCreds.webhookSecret;
          mode = "live";
        }
      }
    }
  }

  if (!secret) {
    // Single-tenant fallback to env (legacy). Unused in multi-tenant deploys.
    const envSecret =
      Deno.env.get("CASHFREE_WEBHOOK_SECRET") ??
      Deno.env.get("CASHFREE_TEST_WEBHOOK_SECRET") ??
      "";
    if (envSecret) {
      const ok = await verifyCashfreeSignature(
        rawBody,
        timestamp,
        signature,
        envSecret,
      );
      if (ok) secret = envSecret;
    }
  }

  if (!secret) {
    console.error(
      `[cashfree-webhook] signature verification failed (tenant=${tenantId ?? "self-hosted"})`,
    );
    // Untrusted payload: nothing changes, but a real attempt it names records the refusal.
    const claimed = resolveAttemptIdFromCashfree(payload?.data);
    if (claimed && SERVICE_ROLE) {
      const admin = createClient(SUPABASE_URL, SERVICE_ROLE, { auth: { persistSession: false, autoRefreshToken: false } });
      await attemptBestEffort(`cashfree signature ${claimed}`, () =>
        noteWebhookSignatureFailure(admin, claimed, "cashfree", "signature verification failed"));
    }
    return new Response("invalid signature", { status: 401 });
  }

  const eventType = payload.type as string;
  console.log(
    `[cashfree-webhook] event=${eventType} mode=${mode} tenant=${tenantId ?? "self-hosted"}`,
  );

  // Service-role client for DB writes.
  const supabase = SERVICE_ROLE
    ? createClient(SUPABASE_URL, SERVICE_ROLE, {
        auth: { persistSession: false, autoRefreshToken: false },
      })
    : null;

  // The SDK's purchase attempt this event answers, when the order was tagged with one.
  const attemptId = resolveAttemptIdFromCashfree(payload?.data);
  const eventAt = typeof payload?.event_time === "string" && !Number.isNaN(Date.parse(payload.event_time))
    ? new Date(payload.event_time).toISOString()
    : new Date().toISOString();

  try {
    switch (eventType) {
      case "PAYMENT_SUCCESS_WEBHOOK": {
        const link = payload?.data?.link;
        const customer = payload?.data?.customer_details;
        const order = payload?.data?.order;
        if (!link?.link_id) {
          return ackIgnore("PAYMENT_SUCCESS without link_id (not a PayCraft link)");
        }
        const parsed = parsePaycraftLinkId(link.link_id);
        if (!parsed) {
          return ackIgnore(
            `link_id ${link.link_id} doesn't match PayCraft format — third-party link`,
          );
        }
        const email = customer?.customer_email;
        if (!email) {
          return ackIgnore("PAYMENT_SUCCESS without customer_email");
        }
        if (!supabase) return ackIgnore("no service role");
        const product = await findLinkProduct(supabase, parsed);
        if (!product) {
          return ackIgnore(
            `no PayCraft product matching prefix ${parsed.productPrefix}`,
          );
        }
        if (attemptId) {
          await attemptBestEffort(`cashfree provider_result ${attemptId}`, () =>
            transitionAttempt(supabase, attemptId, "provider_result", {
              paid_at: eventAt,
              provider_subscription_id: order?.order_id ?? null,
            }));
        }

        // Consumable / one-time packs credit a BALANCE rather than an entitlement row. Cashfree is
        // a one-time-only lane (subscriptions self-skip in its product sync), so this is the
        // product kind it is best suited to sell — and before this branch existed the purchase
        // became a lifetime subscription row instead of the currency the buyer paid for.
        if (product.type === "consumable" || product.type === "one_time") {
          const grant = await handleConsumablePurchase({
            tenantId: product.tenant_id,
            email,
            productId: product.id,
            // The order id is the stable per-purchase anchor; the link id is reused across every
            // purchase of that product, so keying on it would make the SECOND buyer a redelivery
            // of the first and silently grant them nothing.
            stableTxnId: order?.order_id ?? null,
            provider: "cashfree",
            eventType,
            mode,
          });
          if (!grant.granted) {
            console.error(`[cashfree-webhook] consumable grant refused: ${grant.reason}`);
          } else if (attemptId) {
            // A pack credits a balance, not an entitlement record — the credit IS the grant.
            await attemptBestEffort(`cashfree consumable grant ${attemptId}`, () => closeAsGranted(supabase, attemptId));
          }
          return new Response(
            JSON.stringify({ received: true, granted: grant.quantity, balance: grant.balance }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }

        await handleSubscriptionEvent({
          email,
          provider: "cashfree",
          customerId: customer?.customer_phone ?? customer?.customer_id ?? null,
          subscriptionId: `cashfree-link-${link.link_id}`,
          plan: product.sku,
          status: "active",
          mode,
          periodStart: new Date(),
          periodEnd: computePeriodEnd(product),
          cancelAtPeriodEnd: false,
          trialStart: null,
          trialEnd: null,
          tenantId: product.tenant_id,
          eventType,
          attemptId,
        });
        return new Response(JSON.stringify({ received: true }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }

      // Someone who TRIED to buy through a PayCraft link — the customer list's "tried" rows
      // (checkout_attempts, migration 186). Same link → product → app resolution as a success.
      case "PAYMENT_FAILED_WEBHOOK":
      case "PAYMENT_USER_DROPPED_WEBHOOK": {
        const link = payload?.data?.link;
        const parsed = link?.link_id ? parsePaycraftLinkId(link.link_id) : null;
        if (!parsed) return ackIgnore(`${eventType} — not a PayCraft link`);
        if (!supabase) return ackIgnore("no service role");
        const product = await findLinkProduct(supabase, parsed);
        if (!product) return ackIgnore(`${eventType} — no PayCraft product for link ${link.link_id}`);
        const row = attemptRow({
          tenantId: product.tenant_id,
          provider: "cashfree",
          mode,
          email: payload?.data?.customer_details?.customer_email,
          plan: product.sku,
          outcome: eventType === "PAYMENT_FAILED_WEBHOOK" ? "payment_failed" : "abandoned",
          sessionId: payload?.data?.order?.order_id ?? payload?.data?.payment?.cf_payment_id?.toString(),
        });
        if (!row) return ackIgnore(`${eventType} — no buyer email`);
        await recordAttempt(supabase, row, {
          attemptId,
          errorCode: payload?.data?.error_details?.error_code ?? null,
          errorMessage: payload?.data?.error_details?.error_description ?? payload?.data?.payment?.payment_message ?? null,
        });
        return new Response(JSON.stringify({ received: true, attempt: row.outcome }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }

      case "SUBSCRIPTION_AUTHORIZED_WEBHOOK":
      case "SUBSCRIPTION_PAYMENT_SUCCESS_WEBHOOK":
      case "SUBSCRIPTION_CANCELLED_WEBHOOK":
        // UPI Autopay flows — not yet implemented. Ack to stop retries.
        return ackIgnore(`${eventType} — UPI Autopay handling not implemented`);

      default:
        return ackIgnore(`unknown event type ${eventType}`);
    }
  } catch (err) {
    console.error("[cashfree-webhook] processing error:", err);
    if (attemptId && supabase) {
      await attemptBestEffort(`cashfree webhook failure ${attemptId}`, () =>
        closeAsFailed(supabase, attemptId, {
          stage: "webhook",
          error_class: "cashfree_webhook",
          error_code: "processing_error",
          error_message: (err as Error).message,
        }));
    }
    return new Response(`processing error: ${(err as Error).message}`, {
      status: 500,
    });
  }
}));

// A PayCraft link id carries only 6 hex chars of the tenant + product ids, so the real row is found by
// prefix — shared by the success path and the failed / dropped attempts.
// deno-lint-ignore no-explicit-any
async function findLinkProduct(supabase: any, parsed: { tenantPrefix: string; productPrefix: string }) {
  const { data: products } = await supabase
    .from("tenant_products")
    .select("id, sku, tenant_id, type, interval, trial_duration_days")
    .ilike("id", `${parsed.productPrefix}%`)
    .ilike("tenant_id", `${parsed.tenantPrefix}%`);
  return products?.[0] ?? null;
}

function ackIgnore(reason: string): Response {
  return new Response(
    JSON.stringify({ received: true, ignored: true, reason }),
    { status: 200, headers: { "content-type": "application/json" } },
  );
}

function computePeriodEnd(product: {
  type: string;
  interval: string | null;
  trial_duration_days: number | null;
}): Date {
  const now = new Date();
  if (product.type === "lifetime") {
    const far = new Date(now);
    far.setFullYear(far.getFullYear() + 100);
    return far;
  }
  if (product.type === "trial") {
    const days = product.trial_duration_days ?? 7;
    return new Date(now.getTime() + days * 86_400_000);
  }
  const next = new Date(now);
  switch (product.interval) {
    case "month":
      next.setMonth(next.getMonth() + 1);
      break;
    case "quarter":
      next.setMonth(next.getMonth() + 3);
      break;
    case "semiannual":
      next.setMonth(next.getMonth() + 6);
      break;
    case "year":
      next.setFullYear(next.getFullYear() + 1);
      break;
    default:
      next.setMonth(next.getMonth() + 1);
  }
  return next;
}
