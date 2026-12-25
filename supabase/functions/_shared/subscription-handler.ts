import { createClient } from "https://esm.sh/@supabase/supabase-js@2.106.1";
import { reconcileEntitlement, type CanonicalState } from "./entitlement-reconcile.ts";
import { resolveInboundTenant } from "./inbound-tenant.ts";
import { buyerRef } from "./winback-offer.ts";
import { attemptBestEffort, closeAsFailed } from "./payment-attempts.ts";
import { timedPassPeriodEnd } from "./subscription-period.ts";

const supabase = createClient(
  Deno.env.get("SUPABASE_URL")!,
  Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!
);

// E2: the 11 web providers all normalize into this SubscriptionEvent.status vocab; fold it onto
// the Phase-1 canonical machine (cmp-paycraft SubscriptionState). grace/on-hold correctness lives
// on the native (Apple/Play) path; web PSPs surface past_due (billing retry → inactive) and unpaid
// (dunning exhausted → expired). `active` + cancelAtPeriodEnd ⇒ active_non_renewing (still entitled).
export function mapWebStatusToCanonical(status: string, cancelAtPeriodEnd: boolean): CanonicalState {
  switch (status) {
    case "trialing":
      return "trial";
    case "active":
      return cancelAtPeriodEnd ? "active_non_renewing" : "active";
    case "past_due":
      return "on_billing_retry"; // billing issue → inactive
    case "unpaid":
      return "expired";
    case "canceled":
      return "cancelled";
    default:
      return "pending";
  }
}

export interface SubscriptionEvent {
  email: string | null;
  provider: string;
  customerId: string | null;
  subscriptionId: string;
  plan: string | null;
  status: "active" | "canceled" | "past_due" | "unpaid" | "trialing" | string;
  periodStart: Date | null;
  periodEnd: Date | null;
  cancelAtPeriodEnd: boolean;
  /** "test" for sk_test_ keys, "live" for sk_live_ keys. Prevents sandbox rows affecting is_premium() in production. */
  mode: "test" | "live";
  /** Tenant ID from webhook URL path. NULL = single-tenant (self-hosted). */
  tenantId: string | null;
  /** Stripe event type for webhook logging. */
  eventType?: string;
  /** Provider-emitted trial start. NULL when no trial. PayCraft v1.1 (AR-010, TR-001). */
  trialStart?: Date | null;
  /** Provider-emitted trial end. NULL when no trial. Client computes isInTrial from this. */
  trialEnd?: Date | null;
  /**
   * The app the event belongs to (Play `packageName` / Apple `bundleId`), when the endpoint is
   * per-deployment rather than per-tenant. Resolved against `tenants.app_identifier`.
   */
  appIdentifier?: string | null;
  /**
   * The SDK's purchase attempt this event answers (migration 210), when the provider echoed it (Stripe
   * metadata / client_reference_id, Razorpay notes, Cashfree order_tags). The entitlement write closes it as
   * granted; a handler failure closes it as failed at stage `webhook`.
   */
  attemptId?: string | null;
  /** The buyer's country as the PROVIDER reported it (alpha-2), e.g. Stripe's checkout customer address. */
  country?: string | null;
}

export async function handleSubscriptionEvent(data: SubscriptionEvent) {
  const startTime = Date.now();

  // Tenant fail-safe. A multi-tenant deployment MUST attribute the subscription to a
  // tenant, or check_premium_with_device()'s `tenant_id IS NOT DISTINCT FROM` filter
  // rejects it (NULL sub never matches a tenant-scoped device) and is_premium is silently
  // always-false. If the webhook URL omitted /{tenant_id} (data.tenantId===null) but this
  // provider is configured for exactly ONE tenant, attribute to it. If >1, reject rather
  // than write a NULL-tenant row. Zero provider-tenants ⇒ genuine single-tenant self-hosted
  // deployment ⇒ NULL is correct and preserved.
  // Delegated to the shared inbound resolver (path → app_identifier → sole provider tenant →
  // self-hosted null). The rule used to live here and only here, which is why the STORE lanes —
  // which never call this function — had no attribution at all.
  if (!data.tenantId) {
    const resolved = await resolveInboundTenant({
      tenantIdFromPath: data.tenantId,
      appIdentifier: data.appIdentifier ?? null,
      provider: data.provider,
    });
    data.tenantId = resolved.tenantId;
  }

  console.log(`Processing subscription event: provider=${data.provider}, sub=${data.subscriptionId}, status=${data.status}, tenant=${data.tenantId || "self-hosted"}`);

  let logStatus: "success" | "failed" = "success";
  let logError: string | null = null;

  // Fetch the pre-image row (best-effort) so we can populate `before_jsonb` in
  // the audit emit. Failure is non-fatal — we just emit with before=null.
  let beforeRow: Record<string, any> | null = null;
  try {
    let preQuery = supabase
      .from("subscriptions")
      .select("*")
      .eq("provider_subscription_id", data.subscriptionId)
      .limit(1);
    if (data.tenantId) preQuery = preQuery.eq("tenant_id", data.tenantId);
    const { data: rows } = await preQuery;
    if (rows && rows.length > 0) beforeRow = rows[0];
  } catch (_preErr) {
    // Swallow — pre-image is best-effort.
  }

  try {
    if (data.email) {
      // Full upsert — we have the email (checkout completed). A one-time lane sets a lifetime periodEnd
      // at its own webhook (B1, subscription-period.ts); the handler just persists whatever it was given.
      const row: Record<string, any> = {
        email: data.email.toLowerCase(),
        provider: data.provider,
        provider_customer_id: data.customerId,
        provider_subscription_id: data.subscriptionId,
        plan: data.plan || "unknown",
        status: data.status,
        mode: data.mode,
        current_period_start: data.periodStart?.toISOString(),
        current_period_end: data.periodEnd?.toISOString(),
        cancel_at_period_end: data.cancelAtPeriodEnd,
        trial_start: data.trialStart?.toISOString() ?? null,
        trial_end: data.trialEnd?.toISOString() ?? null,
        updated_at: new Date().toISOString(),
      };
      if (data.tenantId) row.tenant_id = data.tenantId;
      // Only when the provider said: a later event without it must not erase the recorded country.
      if (data.country) row.country = data.country.toUpperCase();

      // Find-then-write, not upsert: the per-tenant key is an EXPRESSION index
      // (COALESCE(tenant_id, …), email) that ON CONFLICT cannot name, and naming the index made every
      // tenant checkout fail with `column "idx_subscriptions_tenant_email" does not exist`.
      // ponytail: a concurrent duplicate insert hits the unique index and throws → the provider retries
      // and lands on the update path.
      let existingQuery = supabase.from("subscriptions")
        .select("id, current_period_end, plan, status, provider_subscription_id, mode").eq("email", row.email).limit(1);
      existingQuery = data.tenantId
        ? existingQuery.eq("tenant_id", data.tenantId)
        : existingQuery.is("tenant_id", null);
      const { data: existing, error: lookupError } = await existingQuery;
      if (lookupError) throw new Error(`DB lookup failed: ${lookupError.message}`);

      // Timed access pass (migration 247): a one_time product carrying access_duration_hours grants
      // premium for THAT window, not the lifetime period its one-time webhook stamped. Done here — the
      // single full-upsert chokepoint every PSP webhook funnels through — so all ten PSP lanes honour it
      // with one override. Stacks from the buyer's existing period end, so a second pass extends.
      // A one-time purchase never renews; and a pass bought ON TOP of a live subscription must not replace it.
      let oneTime = false;
      let keepSubscription = false;
      if (data.plan) {
        const productOf = async (sku: string) => {
          let pq = supabase.from("tenant_products").select("type, access_duration_hours").eq("sku", sku).limit(1);
          pq = data.tenantId ? pq.eq("tenant_id", data.tenantId) : pq.is("tenant_id", null);
          return (await pq.maybeSingle()).data as { type?: string; access_duration_hours?: number | null } | null;
        };
        const prod = await productOf(data.plan);
        oneTime = prod?.type === "one_time";
        if (oneTime) row.cancel_at_period_end = true;
        if (oneTime && prod?.access_duration_hours) {
          // Only a window of the SAME mode is built on: a sandbox pass must never push a live one out (or the
          // other way round) — a live pass bought after a test one expired an hour late (2026-12-25).
          const held = existing && existing.length > 0 && (existing[0].mode ?? "live") === data.mode ? existing[0] : null;
          const prior = held?.current_period_end ? new Date(held.current_period_end) : null;
          // A redelivery of the SAME payment must not add its hours a second time: the window it was granted
          // is on its entitlement record (keyed on the payment id), so it is read back instead of restacked.
          const { data: seen } = await supabase.from("entitlement_records").select("expires_at")
            .eq("provider", data.provider).eq("stable_txn_id", data.subscriptionId).maybeSingle();
          const granted = seen?.expires_at ? new Date(seen.expires_at) : null;
          const replay = granted !== null && granted.getTime() < Date.now() + 50 * 365 * 86_400_000;
          const end = replay ? granted! : timedPassPeriodEnd(prod.access_duration_hours, new Date(), prior);
          row.current_period_end = (replay && prior && prior > end ? prior : end).toISOString();
          // The canonical entitlement below gets the SAME window. It used to be handed the far-future period the
          // one-time webhook stamps, so a one-hour pass read as expiring in 2126 and set to renew (2026-12-25).
          data.periodEnd = end;
          // The buyer already holds a live subscription (another provider id, still inside its period, a
          // recurring plan): the row stays that subscription's — only its end moves out by the pass. Replacing
          // it dropped the subscription id, so the next renewal webhook found no row to extend.
          if (
            held && prior && prior.getTime() > Date.now() &&
            held.provider_subscription_id && held.provider_subscription_id !== data.subscriptionId &&
            ["active", "trialing", "past_due"].includes(String(held.status)) &&
            (await productOf(String(held.plan)))?.type === "subscription"
          ) keepSubscription = true;
        }
      }

      // One row per buyer, whatever the mode — so a TEST event must not take over a row that is live and still
      // running: the live access stays, and the test grant is kept on its (sandbox) entitlement record only.
      const current = existing && existing.length > 0 ? existing[0] : null;
      const liveKept = data.mode === "test" && current !== null && (current.mode ?? "live") === "live" &&
        ["active", "trialing", "past_due"].includes(String(current.status)) &&
        !!current.current_period_end && new Date(current.current_period_end).getTime() > Date.now();

      const { error } = liveKept
        ? { error: null }
        : keepSubscription
        ? await supabase.from("subscriptions")
          .update({ current_period_end: row.current_period_end, updated_at: row.updated_at }).eq("id", existing![0].id)
        : existing && existing.length > 0
        ? await supabase.from("subscriptions").update(row).eq("id", existing[0].id)
        : await supabase.from("subscriptions").insert(row);
      if (error) {
        throw new Error(`DB upsert failed: ${error.message}`);
      }
      console.log(`Subscription upserted for ${data.email}`);

      // AC-24: emit audit log row on successful upsert.
      await emitSubscriptionAudit(data, beforeRow, row);

      // E2: fold the web event onto the canonical entitlement record (D5 single SoT).
      await reconcileWebEntitlement(data, data.email.toLowerCase(), oneTime);

      // Win-back: a paying subscription redeems the offer this buyer applied at checkout (applied_ref is the
      // account the checkout ran as — the same hash checkout-initiate stored). Best-effort: never fails the webhook.
      if (data.tenantId && (data.status === "active" || data.status === "trialing")) {
        try {
          const ref = await buyerRef(data.tenantId, data.email, null)
          await supabase.from("winback_offers").update({ redeemed_at: new Date().toISOString() })
            .eq("tenant_id", data.tenantId).eq("applied_ref", ref).is("redeemed_at", null).not("applied_at", "is", null)
        } catch (e) {
          console.warn(`winback redemption mark failed: ${(e as Error).message}`)
        }
      }
    } else {
      // Partial update — by subscription ID (renewals, cancellations)
      const updateData: Record<string, any> = {
        status: data.status,
        cancel_at_period_end: data.cancelAtPeriodEnd,
        updated_at: new Date().toISOString(),
      };
      if (data.periodStart) updateData.current_period_start = data.periodStart.toISOString();
      if (data.periodEnd) updateData.current_period_end = data.periodEnd.toISOString();
      // Trial fields: only update if provided. `undefined` skips; explicit `null` clears.
      // Provider may emit trial_end on subscription.updated when a trial is extended.
      if (data.trialStart !== undefined) {
        updateData.trial_start = data.trialStart?.toISOString() ?? null;
      }
      if (data.trialEnd !== undefined) {
        updateData.trial_end = data.trialEnd?.toISOString() ?? null;
      }

      let query = supabase
        .from("subscriptions")
        .update(updateData)
        .eq("provider_subscription_id", data.subscriptionId);

      // Scope to tenant if multi-tenant
      if (data.tenantId) {
        query = query.eq("tenant_id", data.tenantId);
      }

      const { error } = await query;

      if (error) {
        throw new Error(`DB update failed: ${error.message}`);
      }
      console.log(`Subscription updated: ${data.subscriptionId} → ${data.status}`);

      // AC-24: emit audit log row on successful update.
      await emitSubscriptionAudit(data, beforeRow, updateData);

      // E2: fold onto the canonical record. Preserve identity from the pre-image row so a
      // partial (no-email) update does not clobber app_user_id with a fallback.
      const appUserId = (beforeRow?.email as string | undefined)?.toLowerCase() ??
        data.customerId ?? data.subscriptionId;
      // A status-only event (renewal, past_due, cancel) names no plan; keep the row's, or the entitlement's
      // product_id is overwritten with "unknown" on every renewal (seen live on a past_due row, 2026-12-02).
      if (data.plan == null && typeof beforeRow?.plan === "string") data.plan = beforeRow.plan;
      await reconcileWebEntitlement(data, appUserId);
    }
  } catch (err: any) {
    logStatus = "failed";
    logError = err.message;
    console.error("Subscription handler error:", err);
    // Re-throw after logging
    await logWebhookEvent(data, startTime, logStatus, logError);
    throw err;
  }

  await logWebhookEvent(data, startTime, logStatus, logError);
}

/**
 * AC-24 — Emit a tenant_audit_log row via the audit_log_emit() RPC after a
 * successful subscription upsert/update. Failure NEVER fails the webhook;
 * audit logging is best-effort observability, not transactional invariance.
 *
 * Action verb is derived from data.status:
 *   - "canceled"   → "subscription.cancel"
 *   - "trialing"   → "subscription.trial"
 *   - otherwise    → "subscription.upsert" (full upsert with email) or
 *                    "subscription.update" (partial update by sub id)
 */
export async function emitSubscriptionAudit(
  data: SubscriptionEvent,
  beforeRow: Record<string, any> | null,
  afterRow: Record<string, any>,
): Promise<void> {
  // Single-tenant rows (tenantId=null) cannot satisfy the NOT NULL tenant_id
  // FK on tenant_audit_log. Skip audit emit in self-hosted single-tenant mode.
  if (!data.tenantId) return;

  let action: string;
  if (data.status === "canceled") {
    action = "subscription.cancel";
  } else if (data.status === "trialing") {
    action = "subscription.trial";
  } else if (data.email) {
    action = "subscription.upsert";
  } else {
    action = "subscription.update";
  }

  const resource = data.email
    ? `subscriptions:email=${data.email.toLowerCase()}`
    : `subscriptions:provider_subscription_id=${data.subscriptionId}`;

  try {
    const { error } = await supabase.rpc("audit_log_emit", {
      p_tenant_id: data.tenantId,
      p_actor_user_id: null,
      p_actor_type: "webhook",
      p_action: action,
      p_resource: resource,
      p_before: beforeRow,
      p_after: afterRow,
      p_ip: null,
      p_user_agent: `${data.provider}-webhook`,
    });
    if (error) {
      console.error("audit_log_emit RPC error (non-fatal):", error.message);
    }
  } catch (auditErr) {
    // Audit failure must NEVER fail the webhook.
    console.error("audit_log_emit threw (non-fatal):", auditErr);
  }
}

/**
 * E2 — fold a successful web-provider subscription event onto the canonical entitlement_records
 * SoT (D5). Keyed idempotently by (provider, stable_txn_id=subscriptionId), out-of-order-safe via
 * the reconcile engine's latest_event_ts guard. Best-effort like audit emit: a reconcile failure
 * (e.g. entitlement_records not yet migrated in this env) is logged, never fails the webhook — the
 * legacy `subscriptions` gating path is unaffected.
 */
async function reconcileWebEntitlement(data: SubscriptionEvent, appUserId: string, oneTime = false): Promise<void> {
  try {
    await reconcileEntitlement({
      appUserId,
      tenantId: data.tenantId,
      provider: data.provider,
      productId: data.plan ?? "unknown",
      stableTxnId: data.subscriptionId,
      canonicalState: mapWebStatusToCanonical(data.status, data.cancelAtPeriodEnd),
      expiresAt: data.periodEnd?.toISOString() ?? null,
      willRenew: !data.cancelAtPeriodEnd && !oneTime,
      inGraceUntil: null,
      isSandbox: data.mode === "test",
      latestEventTs: new Date().toISOString(),
      rawStoreState: { status: data.status, plan: data.plan, mode: data.mode },
    }, { attemptId: data.attemptId ?? null });
  } catch (reconcileErr) {
    // Reconcile must NEVER fail the webhook — the subscriptions table remains the live gating path.
    console.error("reconcileWebEntitlement threw (non-fatal):", (reconcileErr as Error).message);
  }
}

async function logWebhookEvent(
  data: SubscriptionEvent,
  startTime: number,
  status: "success" | "failed",
  errorMessage: string | null,
) {
  try {
    await supabase.from("webhook_logs").insert({
      tenant_id: data.tenantId,
      provider: data.provider,
      event_type: data.eventType || "unknown",
      status,
      payload_redacted: {
        subscription_id: data.subscriptionId,
        plan: data.plan,
        subscription_status: data.status,
        mode: data.mode,
        // Email redacted for security
        has_email: !!data.email,
      },
      error_message: errorMessage,
      processing_ms: Date.now() - startTime,
      mode: data.mode,
    });
  } catch (logErr) {
    // Never let logging failure break the webhook
    console.error("Failed to log webhook event:", logErr);
  }
  // The attempt this event answers failed at the webhook: closed as failed with the handler's reason
  // (or, when it can no longer move, the failure is kept on its timeline). Never fails the webhook.
  const attemptId = data.attemptId;
  if (status === "failed" && attemptId) {
    await attemptBestEffort(`webhook failure ${attemptId}`, () =>
      closeAsFailed(supabase, attemptId, {
        stage: "webhook",
        error_class: `${data.provider}_webhook`,
        error_code: "handler_failed",
        error_message: errorMessage,
      }));
  }
}
