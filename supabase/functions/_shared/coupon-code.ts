// A buyer-entered coupon code at checkout (migration 260). Pure rules here; checkout-initiate and the PSP
// webhooks do the I/O. The code is checked on the SERVER against tenant_coupons — a client-side preview
// (coupon-validate) decides nothing.

export interface CouponRow {
  id: string
  code: string
  percent_off: number
  duration: string // once | repeating | forever
  duration_in_months: number | null
  max_redemptions: number | null
  times_redeemed: number
  redeem_by: string | null
  applies_to_product_ids: string[] | null
  active: boolean
  razorpay_offer_id?: string | null
  /** Discounted copies of Razorpay plans made for this code (migration 262). */
  razorpay_discount_plan_ids?: Record<string, string> | null
}

/**
 * How a buyer-entered code can discount a Razorpay PLAN, or null when it cannot (checkout answers
 * `coupon_not_supported`):
 *   offer            the code has a Razorpay Offer — Razorpay applies it.
 *   discounted_plan  lasts for the subscription's life: a discounted copy of the plan.
 *   first_period     the first period only: charged up front at the discounted price, the plan's own
 *                    billing starting one period later. Not with a trial — nothing is due up front.
 * A discount for a set number of months has no shape without an Offer.
 */
export type RazorpayPlanCode = "offer" | "discounted_plan" | "first_period"
export function razorpayPlanCode(
  c: Pick<CouponRow, "duration" | "razorpay_offer_id">,
  trialDays: number,
): RazorpayPlanCode | null {
  if (c.razorpay_offer_id) return "offer"
  if (c.duration === "forever") return "discounted_plan"
  if (c.duration === "once" && trialDays <= 0) return "first_period"
  return null
}

export type CouponError =
  | "coupon_invalid" // no such code, or switched off
  | "coupon_expired" // past redeem_by
  | "coupon_exhausted" // max_redemptions reached
  | "coupon_not_for_product" // the code is limited to other products

/** Why [coupon] cannot be used on [productId] now, or null when it can. */
export function couponRefusal(coupon: CouponRow | null, productId: string, nowMs: number): CouponError | null {
  if (!coupon || !coupon.active) return "coupon_invalid"
  if (coupon.redeem_by && Date.parse(coupon.redeem_by) <= nowMs) return "coupon_expired"
  if (coupon.max_redemptions != null && coupon.times_redeemed >= coupon.max_redemptions) return "coupon_exhausted"
  const only = coupon.applies_to_product_ids ?? []
  if (only.length > 0 && !only.includes(productId)) return "coupon_not_for_product"
  return null
}

export const COUPON_MESSAGES: Record<string, string> = {
  coupon_invalid: "This code is not valid.",
  coupon_expired: "This code has expired.",
  coupon_exhausted: "This code has been used up.",
  coupon_not_for_product: "This code does not apply to this product.",
  coupon_already_used: "You have already used this code.",
  coupon_not_supported: "This code cannot be used with this way to pay. Choose another one.",
  coupon_amount_too_low: "The discounted price is below what this way to pay accepts. Choose another one.",
  coupon_with_offer: "A code cannot be combined with another offer.",
  coupon_already_subscribed: "You already have an active plan, so this code cannot be applied.",
}

/** The price after the discount, in minor units. Rounded down: a rounding never charges more than promised. */
export function discounted(amount: number, percentOff: number): number {
  return Math.floor((amount * (100 - percentOff)) / 100)
}

/**
 * The Stripe coupon id for this code. Deterministic and carrying its own terms, so it is created on first
 * use in whichever account (test or live) the checkout runs in, and an edited code gets a new Stripe coupon
 * instead of silently charging the old discount.
 */
export function stripeCouponId(c: Pick<CouponRow, "id" | "percent_off" | "duration" | "duration_in_months">): string {
  return `pc_${c.id}_${c.percent_off}_${c.duration}${c.duration === "repeating" ? c.duration_in_months : ""}`
}

/** One free grant per buyer per code per mode: the idempotency key of a 100%-off redemption. */
export function grantRef(couponId: string, mode: string, email: string): string {
  return `coupon:${couponId}:${mode}:${email.trim().toLowerCase()}`
}

const INTERVAL_MONTHS: Record<string, number> = { week: 0.25, month: 1, quarter: 3, semiannual: 6, year: 12 }

/**
 * How long a 100%-off code comps a PLAN for: once = one billing period, repeating = its months, forever =
 * 100 years (what "lifetime" already means in this schema). It never renews — nothing was authorised to charge.
 */
export function compEnd(c: Pick<CouponRow, "duration" | "duration_in_months">, interval: string | null, from: Date): Date {
  const end = new Date(from)
  if (c.duration === "forever") {
    end.setUTCFullYear(end.getUTCFullYear() + 100)
    return end
  }
  const months = c.duration === "repeating" ? (c.duration_in_months ?? 1) : (INTERVAL_MONTHS[interval ?? "month"] ?? 1)
  if (months < 1) end.setUTCDate(end.getUTCDate() + 7)
  else end.setUTCMonth(end.getUTCMonth() + months)
  return end
}

/**
 * Count a PAID purchase that used a code — called by a PSP webhook with the coupon id the checkout put in the
 * provider's metadata / notes. Best-effort and idempotent on [ref]: a failure here never fails a webhook whose
 * buyer has paid.
 */
export async function recordPaidCoupon(
  // deno-lint-ignore no-explicit-any
  supabase: any,
  i: { tenantId: string | null; couponId: string | null | undefined; email: string | null; sku: string | null; mode: string; ref: string },
): Promise<void> {
  if (!i.tenantId || !i.couponId || !i.email) return
  try {
    const { error } = await supabase.rpc("tenant_coupon_redeem", {
      p_tenant_id: i.tenantId, p_coupon_id: i.couponId, p_email: i.email, p_sku: i.sku, p_mode: i.mode, p_kind: "paid", p_ref: i.ref,
    })
    if (error) console.error(`[coupon] redemption not recorded for ${i.ref}: ${error.message}`)
  } catch (e) {
    console.error(`[coupon] redemption not recorded for ${i.ref}: ${(e as Error).message}`)
  }
}
