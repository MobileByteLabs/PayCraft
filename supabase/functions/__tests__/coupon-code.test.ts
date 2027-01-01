import { assertEquals } from "https://deno.land/std@0.208.0/assert/mod.ts"
import { compEnd, couponRefusal, type CouponRow, discounted, grantRef, razorpayPlanCode, stripeCouponId } from "../_shared/coupon-code.ts"

const NOW = Date.parse("2026-12-29T00:00:00Z")
const base: CouponRow = {
  id: "c1", code: "LAUNCH", percent_off: 50, duration: "once", duration_in_months: null,
  max_redemptions: null, times_redeemed: 0, redeem_by: null, applies_to_product_ids: [], active: true,
}

Deno.test("a live code for any product is usable", () => {
  assertEquals(couponRefusal(base, "p1", NOW), null)
})

Deno.test("each refusal has its own code", () => {
  assertEquals(couponRefusal(null, "p1", NOW), "coupon_invalid")
  assertEquals(couponRefusal({ ...base, active: false }, "p1", NOW), "coupon_invalid")
  assertEquals(couponRefusal({ ...base, redeem_by: "2026-12-28T00:00:00Z" }, "p1", NOW), "coupon_expired")
  assertEquals(couponRefusal({ ...base, max_redemptions: 2, times_redeemed: 2 }, "p1", NOW), "coupon_exhausted")
  assertEquals(couponRefusal({ ...base, max_redemptions: 2, times_redeemed: 1 }, "p1", NOW), null)
  assertEquals(couponRefusal({ ...base, applies_to_product_ids: ["p2"] }, "p1", NOW), "coupon_not_for_product")
  assertEquals(couponRefusal({ ...base, applies_to_product_ids: ["p2", "p1"] }, "p1", NOW), null)
})

Deno.test("the discount rounds down and 100% is zero", () => {
  assertEquals(discounted(79900, 50), 39950)
  assertEquals(discounted(999, 80), 199)
  assertEquals(discounted(100, 100), 0)
})

Deno.test("the Stripe coupon id changes when the terms change", () => {
  assertEquals(stripeCouponId(base), "pc_c1_50_once")
  assertEquals(stripeCouponId({ ...base, percent_off: 80, duration: "repeating", duration_in_months: 3 }), "pc_c1_80_repeating3")
})

Deno.test("a free grant is keyed per buyer, per mode, case-insensitive", () => {
  assertEquals(grantRef("c1", "live", " A@B.com "), "coupon:c1:live:a@b.com")
})

Deno.test("a comped plan lasts one period, the repeating months, or a lifetime", () => {
  const from = new Date("2026-12-29T00:00:00Z")
  assertEquals(compEnd(base, "month", from).toISOString(), "2027-01-29T00:00:00.000Z")
  assertEquals(compEnd(base, "year", from).toISOString(), "2027-12-29T00:00:00.000Z")
  assertEquals(compEnd(base, "week", from).toISOString(), "2027-01-05T00:00:00.000Z")
  assertEquals(compEnd({ duration: "repeating", duration_in_months: 3 }, "year", from).toISOString(), "2027-03-29T00:00:00.000Z")
  assertEquals(compEnd({ duration: "forever", duration_in_months: null }, "month", from).getUTCFullYear(), 2126)
})

Deno.test("a Razorpay plan takes a code through an offer, a discounted plan or an up-front first period", () => {
  assertEquals(razorpayPlanCode({ duration: "repeating", razorpay_offer_id: "offer_1" }, 7), "offer")
  assertEquals(razorpayPlanCode({ duration: "forever", razorpay_offer_id: null }, 7), "discounted_plan")
  assertEquals(razorpayPlanCode({ duration: "once", razorpay_offer_id: null }, 0), "first_period")
  // Nothing is due up front during a trial, and a set number of months has no shape without an offer.
  assertEquals(razorpayPlanCode({ duration: "once", razorpay_offer_id: null }, 7), null)
  assertEquals(razorpayPlanCode({ duration: "repeating", razorpay_offer_id: null }, 0), null)
})
