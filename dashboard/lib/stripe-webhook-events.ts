import type Stripe from "stripe"

/**
 * Every Stripe event the stripe-webhook function acts on — the ONE list, used when an endpoint is created
 * (OAuth connect) and when an existing one is repaired (Providers ▸ Stripe ▸ Test webhook).
 *
 * The endpoint used to be created with subscription and checkout events only, so a refund or a dispute never
 * reached PayCraft: a refunded credit pack kept its units and the owner got no chargeback alert.
 */
export const STRIPE_WEBHOOK_EVENTS: Stripe.WebhookEndpointCreateParams.EnabledEvent[] = [
  "customer.subscription.created",
  "customer.subscription.updated",
  "customer.subscription.deleted",
  // The webhook acts on `invoice.paid` (renewal → active, billing issue recovered), not payment_succeeded.
  "invoice.paid",
  "invoice.payment_succeeded",
  "invoice.payment_failed",
  "checkout.session.completed",
  "checkout.session.async_payment_succeeded",
  "checkout.session.async_payment_failed",
  "checkout.session.expired",
  "charge.refunded",
  "charge.dispute.created",
  "charge.dispute.closed",
]

/** The events [enabled] lacks. An endpoint subscribed to everything (`*`) lacks none. */
export function missingStripeEvents(enabled: readonly string[]): string[] {
  if (enabled.includes("*")) return []
  return STRIPE_WEBHOOK_EVENTS.filter((e) => !enabled.includes(e))
}
