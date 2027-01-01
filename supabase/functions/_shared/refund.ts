import type { AlertDraft } from "./alert-channels.ts";

/**
 * M3 (refund parity) — visibility half, per the operator-chosen policy: a provider refund is RECORDED
 * and the owner is ALERTED, but entitlement is NOT auto-changed for a recurring subscription (a
 * single-cycle or partial/courtesy refund is not a cancellation — a real cancel arrives on the
 * provider's own cancel event, and the owner can revoke manually via /v1/subscribers/cancel). The
 * one-time auto-revoke half is deferred: reversing an entitlement on the wrong row is itself a money
 * bug, and the per-provider one-time target (consumable balance vs subscription row) differs.
 *
 * Before this, Razorpay / Paddle / PayPal / Paystack / LemonSqueezy refunds were dropped on the floor,
 * so a refunded buyer kept access and the owner never knew (only Stripe + the native stores revoked).
 *
 * Pure + side-effect-free: the webhooks build the draft here and hand it to deliverAlert(db, draft).
 */

export interface RefundFacts {
  provider: string;
  tenantId: string | null;
  /** The subscription this refund is against, when the event names it (Paddle sub_id, LS subscription_id). */
  subscriptionRef?: string | null;
  /** The provider payment / transaction / sale / refund id — always something to trace it by. */
  paymentRef?: string | null;
  /** Minor units as the provider reports them; omitted when unknown. */
  amountMinor?: number | null;
  currency?: string | null;
  /** false for a partial refund — surfaced so the owner can judge whether to revoke. */
  isFull?: boolean;
  mode?: "test" | "live";
}

/** A stable, human one-liner for the alert body + a dedupe key so one refund alerts once per 24h. */
export function refundAlertDraft(f: RefundFacts, at: Date = new Date()): AlertDraft {
  const ref = f.subscriptionRef || f.paymentRef || "unknown";
  const amount =
    f.amountMinor != null && f.currency
      ? ` ${(f.amountMinor / 100).toFixed(2)} ${f.currency.toUpperCase()}`
      : "";
  const scope = f.isFull === false ? "Partial refund" : "Refund";
  return {
    tenantId: f.tenantId ?? "",
    kind: "refund",
    severity: "critical",
    dedupeKey: `refund:${f.provider}:${ref}`,
    title: `${scope} on ${f.provider}${amount}`,
    body:
      `A ${f.provider} payment was refunded${amount}` +
      (f.subscriptionRef ? ` (subscription ${f.subscriptionRef})` : f.paymentRef ? ` (payment ${f.paymentRef})` : "") +
      `. Access was NOT changed automatically — if this ends the subscription, cancel it from the dashboard or POST /v1/subscribers/cancel.`,
    payload: {
      provider: f.provider,
      subscription_ref: f.subscriptionRef ?? null,
      payment_ref: f.paymentRef ?? null,
      amount_minor: f.amountMinor ?? null,
      currency: f.currency ?? null,
      is_full: f.isFull ?? null,
      mode: f.mode ?? null,
    },
    at,
  };
}

/**
 * A chargeback (dispute) is a refund's more urgent sibling: the bank has clawed the funds back, often
 * fraud, and the merchant has a deadline to respond. Same visibility policy — RECORD + ALERT, never
 * auto-revoke (a dispute is not yet a confirmed loss; the owner decides). `respondBy` is surfaced so
 * the owner can act before the window closes.
 */
export interface ChargebackFacts extends RefundFacts {
  /** Provider dispute status (e.g. Stripe `needs_response` / `warning_needs_response`). */
  disputeStatus?: string | null;
  /** When the provider's evidence deadline passes, if known. */
  respondBy?: Date | null;
}

export function chargebackAlertDraft(f: ChargebackFacts, at: Date = new Date()): AlertDraft {
  const ref = f.paymentRef || f.subscriptionRef || "unknown";
  const amount =
    f.amountMinor != null && f.currency
      ? ` ${(f.amountMinor / 100).toFixed(2)} ${f.currency.toUpperCase()}`
      : "";
  const by = f.respondBy ? ` Respond by ${f.respondBy.toISOString().slice(0, 10)}.` : "";
  return {
    tenantId: f.tenantId ?? "",
    kind: "chargeback",
    severity: "critical",
    dedupeKey: `chargeback:${f.provider}:${ref}`,
    title: `Chargeback opened on ${f.provider}${amount}`,
    body:
      `A buyer disputed a ${f.provider} payment${amount}` +
      (f.paymentRef ? ` (charge ${f.paymentRef})` : "") +
      `.${by} Access was NOT changed automatically — respond with evidence in the provider dashboard, ` +
      `and cancel the subscription there or via /v1/subscribers/cancel if you concede.`,
    payload: {
      provider: f.provider,
      subscription_ref: f.subscriptionRef ?? null,
      payment_ref: f.paymentRef ?? null,
      amount_minor: f.amountMinor ?? null,
      currency: f.currency ?? null,
      dispute_status: f.disputeStatus ?? null,
      respond_by: f.respondBy ? f.respondBy.toISOString() : null,
      mode: f.mode ?? null,
    },
    at,
  };
}
