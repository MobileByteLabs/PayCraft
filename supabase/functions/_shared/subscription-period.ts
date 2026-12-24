/**
 * B1 fix: an active subscription row MUST carry a non-null current_period_end. Every premium gate
 * (check_premium_with_device, has_active_subscription, _store_entitlement_premium, …) reads
 * `current_period_end > now()`, and `NULL > now()` is NULL → false, so a null locks out a paying buyer.
 *
 * The providers that hit this are the ONE-TIME lanes — BTCPay, Flutterwave, Midtrans — whose payments
 * have no renewal, so their webhooks had nothing to put in periodEnd and passed null. A one-time
 * purchase is perpetual access (until refunded), exactly the case stripe-webhook already handles by
 * stamping `now()+100yr` for a lifetime price. Those webhooks now do the same via lifetimePeriodEnd(),
 * rather than a blanket default in handleSubscriptionEvent — a blanket default would also fire for a
 * RECURRING renewal that arrives with a null period (e.g. Paystack charge.success on the full-upsert
 * path) and wrongly grant it forever. Keeping the default off means a recurring webhook that forgets
 * its period stays visibly broken (locked out) instead of silently over-granting.
 *
 * ponytail: a one-time payment is treated as perpetual (100yr horizon), matching Stripe's lifetime
 * handling. A product-duration-aware period (plan interval × 1) would be the refinement if one-time
 * passes ever need to expire.
 *
 * Pure + side-effect-free on purpose: subscription-handler.ts builds a Supabase client at import, so
 * the one-time webhooks import this instead (see __tests__/subscription-period.test.ts).
 */

export const LIFETIME_PERIOD_MS = 100 * 365 * 24 * 60 * 60 * 1000;

/** The far-future period end a one-time / lifetime grant persists so it reads as premium. */
export function lifetimePeriodEnd(now: Date = new Date()): Date {
  return new Date(now.getTime() + LIFETIME_PERIOD_MS);
}

/**
 * The period end a TIMED access pass grants (migration 247) — the refinement this file's note
 * anticipated. A one_time product with `access_duration_hours` is premium for exactly that window,
 * then lapses like any expired subscription. Stacking EXTENDS rather than resets: a second pass bought
 * before the first lapses grows from the later of now and the buyer's existing period end, so two 24h
 * passes = 48h. Byte-for-byte the SQL `paycraft_timed_period_end` so the PSP and SQL lanes never
 * disagree about what "24 hours" means.
 */
export function timedPassPeriodEnd(hours: number, now: Date = new Date(), existing: Date | null = null): Date {
  const base = existing && existing.getTime() > now.getTime() ? existing : now;
  return new Date(base.getTime() + hours * 60 * 60 * 1000);
}
