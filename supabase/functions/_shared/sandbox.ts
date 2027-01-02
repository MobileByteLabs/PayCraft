// supabase/functions/_shared/sandbox.ts
//
// The PayCraft sandbox: a built-in TEST provider (`sandbox`) and the events a tester can fire at a sandbox
// subscriber. Pure — what each action turns into is decided here and tested without a database; the
// `sandbox-event` function hands the result to the same handlers a real webhook uses.
//
// Everything sandbox is mode `test`, provider `sandbox`. It never touches a provider and never a live row.
import { effectiveTrial, type TrialFields } from "./trial.ts";
import { lifetimePeriodEnd } from "./subscription-period.ts";

export const SANDBOX = "sandbox";

export const LIFECYCLE_ACTIONS = ["renew", "trial_end", "payment_failed", "cancel", "expire"] as const;
export type LifecycleAction = typeof LIFECYCLE_ACTIONS[number];
export const SANDBOX_ACTIONS = ["purchase", ...LIFECYCLE_ACTIONS, "refund", "dispute", "dispute_won"] as const;
export type SandboxAction = typeof SANDBOX_ACTIONS[number];

export interface SandboxProduct extends TrialFields {
  type: string;
  interval?: string | null;
}
export interface SandboxSubscription {
  status: string;
  current_period_end: string | null;
  cancel_at_period_end?: boolean | null;
}
export interface PeriodFields {
  status: string;
  periodStart: Date | null;
  periodEnd: Date | null;
  cancelAtPeriodEnd: boolean;
  trialStart?: Date | null;
  trialEnd?: Date | null;
}

const DAY = 86_400_000;

/** One billing period after [from]. Calendar months, like the providers bill; an unknown interval is a month. */
export function addInterval(from: Date, interval: string | null | undefined): Date {
  const d = new Date(from.getTime());
  if (interval === "week") return new Date(d.getTime() + 7 * DAY);
  const months = interval === "year" ? 12 : interval === "semiannual" ? 6 : interval === "quarter" ? 3 : 1;
  d.setUTCMonth(d.getUTCMonth() + months);
  return d;
}

/** What a PAID sandbox checkout of [product] records — a trial first when the plan has one, as a provider would. */
export function purchaseFields(product: SandboxProduct, now: Date): PeriodFields {
  if (product.type !== "subscription") {
    // The handler turns this into the product's own window for a timed pass, and keeps it for a lifetime buy.
    return { status: "active", periodStart: now, periodEnd: lifetimePeriodEnd(now), cancelAtPeriodEnd: true, trialStart: null, trialEnd: null };
  }
  const trial = effectiveTrial(product);
  if (trial.enabled) {
    const end = new Date(now.getTime() + trial.days * DAY);
    return { status: "trialing", periodStart: now, periodEnd: end, cancelAtPeriodEnd: false, trialStart: now, trialEnd: end };
  }
  return { status: "active", periodStart: now, periodEnd: addInterval(now, product.interval), cancelAtPeriodEnd: false, trialStart: null, trialEnd: null };
}

/** What a lifecycle event does to a sandbox subscription, or why it cannot happen to this one. */
export function lifecycleFields(
  action: LifecycleAction,
  sub: SandboxSubscription,
  interval: string | null | undefined,
  now: Date,
): PeriodFields | { error: string } {
  const ended = sub.status === "canceled" || sub.status === "unpaid";
  const end = sub.current_period_end ? new Date(sub.current_period_end) : now;
  const keep = sub.cancel_at_period_end === true;
  switch (action) {
    case "renew": {
      if (ended) return { error: "subscription_ended" };
      // The next period starts where the last one ended; a payment that recovers a lapsed one starts now.
      const start = end.getTime() > now.getTime() - DAY ? end : now;
      return { status: "active", periodStart: start, periodEnd: addInterval(start, interval), cancelAtPeriodEnd: false };
    }
    case "trial_end":
      if (sub.status !== "trialing") return { error: "not_in_trial" };
      // A trial the buyer cancelled ends without a charge; otherwise the first period is paid now.
      return keep
        ? { status: "canceled", periodStart: null, periodEnd: now, cancelAtPeriodEnd: true, trialEnd: now }
        : { status: "active", periodStart: now, periodEnd: addInterval(now, interval), cancelAtPeriodEnd: false, trialEnd: now };
    case "payment_failed":
      if (ended) return { error: "subscription_ended" };
      return { status: "past_due", periodStart: null, periodEnd: null, cancelAtPeriodEnd: keep };
    case "cancel":
      if (ended) return { error: "subscription_ended" };
      return { status: sub.status, periodStart: null, periodEnd: null, cancelAtPeriodEnd: true };
    case "expire":
      return { status: "canceled", periodStart: null, periodEnd: now, cancelAtPeriodEnd: true };
  }
}
