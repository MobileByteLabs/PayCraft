// The decisions of `subscription-change`, kept pure so they are tested without a provider (see index.ts).

export interface CallerSubscription {
  provider: string
  provider_subscription_id: string | null
  plan: string
  pending_plan: string | null
  plan_changes_at: string | null
}
export interface PlanProduct {
  sku: string
  type: string
}

const CHANGEABLE = new Set(["stripe", "razorpay"])

const scheduled = (sub: CallerSubscription) => Boolean(sub.pending_plan && sub.plan_changes_at && Date.parse(sub.plan_changes_at) > Date.now())

/** "cancel-scheduled" when the member re-chooses their current plan while a change is scheduled (keep my plan). */
export function changeKind(sub: CallerSubscription, targetSku: string): "change" | "cancel-scheduled" {
  return scheduled(sub) && targetSku === sub.plan ? "cancel-scheduled" : "change"
}

/** Why this change cannot be made, or null when it can. */
export function refusal(sub: CallerSubscription | null, targetSku: string, target: PlanProduct | null): { error: string; status: number } | null {
  if (!sub) return { error: "no_subscription", status: 404 }
  if (changeKind(sub, targetSku) === "cancel-scheduled") return null
  if (!target) return { error: "plan_not_found", status: 404 }
  if (target.type !== "subscription") return { error: "not_a_subscription_plan", status: 409 }
  if (sub.plan === targetSku) return { error: "same_plan", status: 409 }
  if (!CHANGEABLE.has(sub.provider) || !sub.provider_subscription_id) return { error: "change_unsupported_for_provider", status: 501 }
  // ponytail: one scheduled change at a time; cancelling a scheduled Razorpay change is a later endpoint.
  if (scheduled(sub)) return { error: "change_already_scheduled", status: 409 }
  return null
}

/** The currency whose id in `map` is `id` (a product's price/plan ids are keyed by currency). */
export function currencyOf(map: Record<string, string> | null | undefined, id: string): string | null {
  const hit = Object.entries(map ?? {}).find(([, v]) => v === id)
  return hit ? hit[0].toUpperCase() : null
}

/** Stripe: swap the subscription's single item to the new price and invoice the prorated difference now. */
export function stripeChangeForm(itemId: string, priceId: string, sku: string): URLSearchParams {
  return new URLSearchParams({
    "items[0][id]": itemId,
    "items[0][price]": priceId,
    proration_behavior: "always_invoice",
    "metadata[plan_id]": sku,
    "expand[]": "latest_invoice", // the proration invoice, read back by stripeCharge
  })
}

export interface StripeInvoice {
  id?: string
  status?: string
  amount_paid?: number
  currency?: string
  hosted_invoice_url?: string | null
}
export type ChargeOutcome =
  | { charge_status: "paid"; charged: { amount_minor: number; currency: string; receipt_url: string | null } }
  | { charge_status: "none" | "unpaid" }

/** What Stripe took for the change. `previousInvoiceId` is the subscription's latest invoice BEFORE the change:
 *  the same id afterwards means the change made no invoice, so an older payment is never reported as this one. */
export function stripeCharge(invoice: StripeInvoice | string | null | undefined, previousInvoiceId: string | null): ChargeOutcome {
  if (!invoice || typeof invoice === "string" || !invoice.id || invoice.id === previousInvoiceId) return { charge_status: "none" }
  if (invoice.status === "open" || invoice.status === "draft" || invoice.status === "uncollectible") return { charge_status: "unpaid" }
  if (invoice.status !== "paid" || !(Number(invoice.amount_paid) > 0)) return { charge_status: "none" } // a smaller plan: credit, nothing taken
  return { charge_status: "paid", charged: { amount_minor: invoice.amount_paid!, currency: (invoice.currency ?? "").toUpperCase(), receipt_url: invoice.hosted_invoice_url ?? null } }
}

/** Razorpay: swap the plan at the end of the current cycle — mid-cycle proration is not documented. */
export function razorpayChangeBody(planId: string): { plan_id: string; schedule_change_at: "cycle_end" } {
  return { plan_id: planId, schedule_change_at: "cycle_end" }
}
