// supabase/functions/google-rtdn/index.ts
//
// Ingest Google Play Real-time Developer Notifications (RTDN) delivered via a Pub/Sub push
// subscription. The engine NEVER trusts the notification body: it (1) decodes the Pub/Sub
// envelope, (2) re-fetches truth from the Play Developer API purchases.subscriptionsv2.get,
// (3) rejects a purchaseToken reused by a different user, and (4) reconciles ONE canonical record.
//
// Endpoint (E6 wiring): register this URL as the Pub/Sub push endpoint for the RTDN topic
// configured in the Play Console. Service-account credentials for the re-fetch come from play-jwt.ts.
//
// Attempts (migration 210): the SDK launches the Play purchase with `obfuscatedProfileId = attempt_id`
// (obfuscatedAccountId stays the app user), so the re-fetched purchase names the attempt; an older SDK's
// purchase is found through the purchase-token map register-play-purchase wrote. A purchase Play reports as
// entitled moves the attempt to `provider_result` and the reconcile closes it as granted; a failure while
// processing closes it failed at stage `webhook`. Best-effort: attempt bookkeeping never changes an ack.

import { serve } from "https://deno.land/std@0.177.0/http/server.ts";
import { handleConsumablePurchase } from "../_shared/consumable-handler.ts";
import { resolveInboundTenant } from "../_shared/inbound-tenant.ts";
import { googleToCanonical, isEntitledState, reconcileEntitlement } from "../_shared/entitlement-reconcile.ts";
import { latestOwnedExpiry, oneTimeKind, oneTimeProductFacts, playProductToCanonical, refundOneTimeAccess } from "../_shared/one-time-grant.ts";
import { toAlpha2 } from "../_shared/country-code.ts";
import {
  attemptBestEffort,
  closeAsFailed,
  closeAsGranted,
  resolveAttemptIdForPlayToken,
  resolveAttemptIdFromPlay,
  transitionAttempt,
} from "../_shared/payment-attempts.ts";
import { supabaseAdmin } from "../_shared/supabase-admin.ts";
import { tenantPlayDeveloperJwt } from "../_shared/play-jwt.ts";
import { subscriptionsv2Get } from "../_shared/play-api.ts";

/**
 * Resolve the app-supplied account id for a one-time purchase via `purchases.products.get` — and the
 * attempt id the SDK put in `obfuscatedExternalProfileId`.
 *
 * Separate from the subscription path's `subscriptionsv2Get`: managed products are a different
 * Play resource and carry the identifier under `obfuscatedExternalAccountId` on the product
 * purchase itself. `appUserId` is null when the app did not set one, which is a REFUSAL rather than a
 * fallback to the purchase token: attributing a paid grant to a token would mint a throwaway
 * subject the buyer can never sign back into.
 */
async function oneTimeProductPurchase(
  packageName: string,
  sku: string,
  token: string,
  jwt: string,
): Promise<{ appUserId: string | null; attemptId: string | null; raw: Record<string, any> | null }> {
  const res = await fetch(
    `https://androidpublisher.googleapis.com/androidpublisher/v3/applications/${packageName}/purchases/products/${encodeURIComponent(sku)}/tokens/${encodeURIComponent(token)}`,
    { headers: { Authorization: `Bearer ${jwt}` } },
  );
  if (!res.ok) {
    console.error(`[google-rtdn] purchases.products.get failed (${res.status})`);
    return { appUserId: null, attemptId: null, raw: null };
  }
  const purchase = await res.json();
  return {
    appUserId: purchase?.obfuscatedExternalAccountId ?? null,
    attemptId: resolveAttemptIdFromPlay(purchase),
    raw: purchase as Record<string, any>,
  };
}

serve(async (req: Request) => {
  // The purchase attempt this notification answers, once known — read by the failure path below.
  let attemptId: string | null = null;
  try {
    const envelope = await req.json(); // Pub/Sub push: { message: { data: <base64 DeveloperNotification> } }
    const message = envelope.message;
    if (!message?.data) {
      // Pub/Sub subscription-verification pings arrive with no data — ack them.
      return new Response("ok", { status: 200 });
    }
    const rtdn = JSON.parse(
      new TextDecoder().decode(
        Uint8Array.from(atob(message.data), (c) => c.charCodeAt(0)),
      ),
    ); // DeveloperNotification

    // Proof for readiness that Play's notifications reach this deployment for this app (migration 253).
    // Stamped for every kind, a Play Console "Send test notification" included. Never a reason to fail the ack.
    if (typeof rtdn.packageName === "string" && rtdn.packageName) {
      const kind = rtdn.testNotification ? "test" : rtdn.oneTimeProductNotification ? "one_time"
        : rtdn.voidedPurchaseNotification ? "voided" : rtdn.subscriptionNotification ? "subscription" : "other";
      const { error: beatError } = await supabaseAdmin.from("store_notification_heartbeat").upsert({
        provider: "google_play", app_identifier: rtdn.packageName, last_received_at: new Date().toISOString(), last_kind: kind,
      });
      if (beatError) console.error("[google-rtdn] heartbeat:", beatError.message);
    }

    // ── One-time product (consumable pack) ────────────────────────────────────────────────────
    // notificationType 1 = ONE_TIME_PRODUCT_PURCHASED, 2 = ONE_TIME_PRODUCT_CANCELED. Until now
    // this notification fell into the ack-and-drop below, so a pack bought on Play charged the
    // customer and credited nothing.
    //
    // There is no tenant on this endpoint — the Pub/Sub topic is per-DEPLOYMENT — so the grant
    // resolves it from the catalogue row that owns this `sku` as its play_product_id, which the
    // product sync wrote back when it created the product.
    const oneTime = rtdn.oneTimeProductNotification;
    if (oneTime?.purchaseToken && oneTime?.sku) {
      if (oneTime.notificationType !== 1) {
        // Only a PURCHASE grants. A cancellation/refund is a negative ledger row, which belongs
        // with the refund path rather than being inferred here — granting on it would be wrong and
        // silently reversing a spend the player has already made would be worse.
        // ...except an ACCESS pass: CANCELED (2) means canceled or revoked, so its premium row is refunded.
        // No-op for a coin pack or a never-granted pending purchase (no entitlement row keyed on the token).
        if (oneTime.notificationType === 2) await refundOneTimeAccess(supabaseAdmin, "google_play", oneTime.purchaseToken);
        return new Response("ok", { status: 200 });
      }
      const { tenantId: packTenantId } = await resolveInboundTenant({
        appIdentifier: rtdn.packageName,
        provider: "google_play",
      });
      const jwt = await tenantPlayDeveloperJwt(packTenantId);
      // The obfuscated account id is the app's OWN user id, threaded through the purchase by the
      // SDK. It is the only buyer identity Play exposes — there is no email on a store purchase.
      const purchase = await oneTimeProductPurchase(rtdn.packageName, oneTime.sku, oneTime.purchaseToken, jwt);
      const appUserId = purchase.appUserId;
      attemptId = purchase.attemptId;
      if (!appUserId) {
        console.error(`[google-rtdn] one-time purchase ${oneTime.sku} has no account id — cannot attribute the grant`);
        return new Response("ok", { status: 200 });
      }
      // A timed/permanent ACCESS pass grants premium via an entitlement record, not a balance — the
      // server backstop for a pass the SDK's register-play-purchase call may have missed. Only a RESOLVED
      // access product takes this branch; a coin pack (units) and an unresolvable product fall through to
      // the unchanged handleConsumablePurchase path below.
      const facts = packTenantId
        ? await oneTimeProductFacts(supabaseAdmin, packTenantId, "play_product_id", oneTime.sku)
        : null;
      if (facts && oneTimeKind(facts) === "access") {
        const existing = await latestOwnedExpiry(supabaseAdmin, "google_play", appUserId, oneTime.sku, oneTime.purchaseToken);
        const canonical = {
          ...playProductToCanonical(purchase.raw ?? {}, oneTime.sku, oneTime.purchaseToken, {
            appUserId,
            accessDurationHours: facts.accessDurationHours,
            existingExpiry: existing,
            country: toAlpha2(purchase.raw?.regionCode),
          }),
          tenantId: packTenantId,
        };
        await reconcileEntitlement(canonical, { attemptId });
        return new Response("ok", { status: 200 });
      }
      const grant = await handleConsumablePurchase({
        tenantId: null,
        // The APP the purchase happened in — this is what attributes it to a tenant
        // (tenants.app_identifier), exactly as a per-tenant-app scoping requires. Resolving on the
        // sku alone would mis-attribute when two tenants ship the same product id.
        appIdentifier: rtdn.packageName,
        storeProductId: oneTime.sku,
        identity: { kind: "auth_user", value: appUserId },
        // The purchase token is unique per purchase and is what Play redelivers on, so it is the
        // correct idempotency anchor.
        stableTxnId: oneTime.purchaseToken,
        provider: "google_play",
        eventType: `oneTimeProduct.${oneTime.notificationType}`,
      });
      if (!grant.granted) {
        console.error(`[google-rtdn] consumable grant refused for ${oneTime.sku}: ${grant.reason}`);
      } else if (attemptId) {
        // A pack credits a balance, not an entitlement record — the credit IS the grant.
        const packAttempt = attemptId;
        await attemptBestEffort(`google-rtdn consumable grant ${packAttempt}`, async () => {
          await transitionAttempt(supabaseAdmin, packAttempt, "provider_result", {
            paid_at: new Date().toISOString(),
            provider_subscription_id: oneTime.purchaseToken,
          });
          return closeAsGranted(supabaseAdmin, packAttempt);
        });
      }
      return new Response("ok", { status: 200 });
    }

    // A voided SUBSCRIPTION (productType 1): refund, chargeback or revoke. subscriptionsv2 would
    // report it merely as EXPIRED, so it is recorded as `refunded` here — support has to tell a
    // refund from a lapse. Until 2026-11 this notification was acked and dropped.
    const voided = rtdn.voidedPurchaseNotification;
    // A voided ONE-TIME product (productType 2 = PRODUCT_TYPE_ONE_TIME per the RTDN reference; 1 = subscription): flip an ACCESS pass to refunded so premium is lost. A coin
    // pack has no entitlement record → no-op (reversing spent coins is intentionally not done). Until now this
    // fell through to the ack-and-drop below, so a refunded day pass kept its access.
    if (voided?.purchaseToken && voided.productType === 2) {
      await refundOneTimeAccess(supabaseAdmin, "google_play", voided.purchaseToken);
      return new Response("ok", { status: 200 });
    }
    if (voided?.purchaseToken && voided.productType === 1) {
      const { tenantId: voidTenantId } = await resolveInboundTenant({
        appIdentifier: rtdn.packageName,
        provider: "google_play",
      });
      const truth = await subscriptionsv2Get(rtdn.packageName, voided.purchaseToken, await tenantPlayDeveloperJwt(voidTenantId));
      const ev = googleToCanonical(
        truth,
        voided.purchaseToken,
        truth.externalAccountIdentifiers?.obfuscatedExternalAccountId ?? voided.purchaseToken,
      );
      await reconcileEntitlement(
        { ...ev, canonicalState: "refunded", willRenew: false, inGraceUntil: null, tenantId: voidTenantId },
        { preserveOwner: true },
      );
      return new Response("ok", { status: 200 });
    }

    const sub = rtdn.subscriptionNotification;
    if (!sub?.purchaseToken) {
      // Not a subscription notification (test publish / voided one-time product) — ack.
      return new Response("ok", { status: 200 });
    }

    // Attribute to the APP. Until now every Play subscription was reconciled with tenant_id NULL,
    // and a NULL-tenant row never matches check_premium_with_device()'s
    // `tenant_id IS NOT DISTINCT FROM` filter — so is_premium read false for a paying customer on
    // any multi-tenant deployment. Same resolver the consumable path and the web PSPs use. Resolved
    // BEFORE the re-fetch: the app also decides which Play service account may ask Google.
    const { tenantId: subTenantId } = await resolveInboundTenant({
      appIdentifier: rtdn.packageName,
      provider: "google_play",
    });
    // An older SDK's purchase is known only through the token map register-play-purchase wrote; resolved
    // before the re-fetch so a failed re-fetch still lands on the attempt.
    attemptId = await attemptBestEffort(`google-rtdn token map`, () =>
      resolveAttemptIdForPlayToken(supabaseAdmin, sub.purchaseToken));
    const jwt = await tenantPlayDeveloperJwt(subTenantId);
    const truth = await subscriptionsv2Get(rtdn.packageName, sub.purchaseToken, jwt);
    attemptId = resolveAttemptIdFromPlay(truth) ?? attemptId;
    // Prefer the developer-supplied obfuscated account id for stable identity linking.
    const appUserId: string = truth.externalAccountIdentifiers?.obfuscatedExternalAccountId ??
      truth.externalAccountIdentifiers?.externalAccountId ??
      sub.purchaseToken;

    // No reuse guard here: the token came from Google, not a client, and this id is only the
    // hashed obfuscatedAccountId. preserveOwner keeps the owner the SDK's grant/claim set — the
    // old guard rejected every renewal after a restore transfer, and Pub/Sub retried it forever.
    const canonical = { ...googleToCanonical(truth, sub.purchaseToken, appUserId), tenantId: subTenantId };
    // Play says the purchase is live (paid or in trial): that is the provider's answer to the attempt.
    const subAttempt = attemptId;
    if (subAttempt && isEntitledState(canonical.canonicalState)) {
      await attemptBestEffort(`google-rtdn provider_result ${subAttempt}`, () =>
        transitionAttempt(supabaseAdmin, subAttempt, "provider_result", {
          paid_at: typeof truth.startTime === "string" ? new Date(truth.startTime).toISOString() : new Date().toISOString(),
          provider_subscription_id: sub.purchaseToken,
        }));
    }
    await reconcileEntitlement(canonical, { preserveOwner: true, attemptId });
    return new Response("ok", { status: 200 });
  } catch (err) {
    console.error("google-rtdn error:", (err as Error).message);
    const failed = attemptId;
    if (failed) {
      await attemptBestEffort(`google-rtdn failure ${failed}`, () =>
        closeAsFailed(supabaseAdmin, failed, {
          stage: "webhook",
          error_class: "google_rtdn",
          error_code: "processing_error",
          error_message: (err as Error).message,
        }));
    }
    // 500 so Pub/Sub retries transient failures; a poison message eventually dead-letters.
    return new Response((err as Error).message, { status: 500 });
  }
});
