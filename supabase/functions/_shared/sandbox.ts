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
export const SANDBOX_ACTIONS = ["purchase", ...LIFECYCLE_ACTIONS, "advance", "refund", "dispute", "dispute_won", "reset"] as const;
export type SandboxAction = typeof SANDBOX_ACTIONS[number];

export interface SandboxProduct extends TrialFields {
  type: string;
  interval?: string | null;
}
export interface SandboxSubscription {
  status: string;
  current_period_end: string | null;
  cancel_at_period_end?: boolean | null;
  trial_end?: string | null;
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
  const day = d.getUTCDate();
  d.setUTCDate(1);
  d.setUTCMonth(d.getUTCMonth() + months);
  // 31 Jan + a month is the last day of February, as the providers bill it — not 3 March.
  d.setUTCDate(Math.min(day, new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate()));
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

export interface ClockStep extends PeriodFields {
  /** What happened at this point of the moved clock: `shift` (dates only), `trial_end`, `renew`, `expire`. */
  event: "shift" | "trial_end" | "renew" | "expire";
}

/**
 * The movable clock: what [days] passing does to a sandbox subscription. Time itself cannot move (the app
 * compares dates with the real clock), so the subscription's dates move BACK by [days] and everything that
 * came due on the way happens in order — a trial converts (or ends, if cancelled), each period that ran out
 * renews, and a subscription set not to renew ends. A failed payment is not recovered by waiting. A one-time
 * purchase only has its end moved: a timed pass lapses by its date, with no event.
 */
export function clockSteps(
  sub: SandboxSubscription,
  interval: string | null | undefined,
  recurring: boolean,
  days: number,
  now: Date,
): ClockStep[] | { error: string } {
  if (!(Number.isInteger(days) && days >= 1 && days <= 3660)) return { error: "days must be a whole number from 1 to 3660" };
  if (!sub.current_period_end) return { error: "no_period" };
  const back = (iso: string) => new Date(new Date(iso).getTime() - days * DAY);
  let status = sub.status;
  let end = back(sub.current_period_end);
  const keep = sub.cancel_at_period_end === true;
  const trialEnd = sub.trial_end ? back(sub.trial_end) : null;
  const steps: ClockStep[] = [{
    event: "shift", status, periodStart: null, periodEnd: end, cancelAtPeriodEnd: keep,
    ...(trialEnd ? { trialEnd } : {}),
  }];
  if (!recurring) return steps;
  // ponytail: at most 600 periods (11 years of weeks); the day cap keeps real plans far below it.
  for (let i = 0; i < 600 && end.getTime() <= now.getTime(); i++) {
    if (status === "canceled" || status === "unpaid" || status === "past_due") break;
    if (keep) {
      steps.push({ event: "expire", status: "canceled", periodStart: null, periodEnd: end, cancelAtPeriodEnd: true });
      break;
    }
    const start = end;
    end = addInterval(start, interval);
    steps.push({
      event: status === "trialing" ? "trial_end" : "renew", status: "active", periodStart: start, periodEnd: end,
      cancelAtPeriodEnd: false, ...(status === "trialing" ? { trialEnd: start } : {}),
    });
    status = "active";
  }
  return steps;
}
