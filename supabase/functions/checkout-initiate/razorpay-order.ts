/**
 * A Razorpay ORDER for a one-time product (a lifetime unlock, a timed pass, a coin pack) — the per-customer
 * lane that lets the buyer pay on PayCraft's pay page (UPI-only when they chose UPI) and come back to the
 * site, which a reusable payment link can do neither of.
 *
 * The notes are what `razorpay-webhook` reads on `payment.captured` to grant the purchase. They go on the
 * order AND to Razorpay Checkout (the pay page), so the captured payment carries them either way.
 */

export interface OrderProduct {
  id: string
  sku: string
  pricing_mode?: string | null
  global_price_cents?: number | null
  global_currency?: string | null
  base_price_cents?: number | null
  base_currency?: string | null
}

/**
 * What to charge for [product] in [currency]: its worldwide price, a per-country price in that currency, or
 * its base price — the same sources `/config` shows the buyer. Refuses rather than converting: a guessed
 * exchange rate is a wrong charge.
 */
export function orderAmount(
  product: OrderProduct,
  pricing: Array<{ currency: string; amount_cents: number }>,
  currency: string,
): { amount: number; currency: string } | { error: string } {
  const cur = currency.toUpperCase()
  const ok = (n: unknown): n is number => typeof n === "number" && Number.isInteger(n) && n > 0
  if (product.pricing_mode === "global" && product.global_currency?.toUpperCase() === cur && ok(product.global_price_cents)) {
    return { amount: product.global_price_cents, currency: cur }
  }
  const row = pricing.find((r) => r.currency?.toUpperCase() === cur && ok(r.amount_cents))
  if (row) return { amount: row.amount_cents, currency: cur }
  if (product.base_currency?.toUpperCase() === cur && ok(product.base_price_cents)) {
    return { amount: product.base_price_cents, currency: cur }
  }
  return { error: `product ${product.sku} has no price in ${cur}` }
}

export function orderNotes(i: {
  email: string
  tenantId: string
  productId: string
  sku: string
  mode: "live" | "test"
  attemptId: string | null
  couponId?: string | null
}): Record<string, string> {
  return {
    paycraft_email: i.email,
    paycraft_plan: i.sku,
    paycraft_mode: i.mode,
    paycraft_tenant_id: i.tenantId,
    paycraft_product_id: i.productId,
    ...(i.attemptId ? { attempt_id: i.attemptId } : {}),
    ...(i.couponId ? { paycraft_coupon_id: i.couponId } : {}),
  }
}

/** The body of `POST /v1/orders`. `receipt` is Razorpay's own 40-character limit. */
export function orderPayload(amount: number, currency: string, notes: Record<string, string>, nowMs: number) {
  return { amount, currency, receipt: `pc_${notes.paycraft_plan}_${nowMs}`.slice(0, 40), notes }
}
