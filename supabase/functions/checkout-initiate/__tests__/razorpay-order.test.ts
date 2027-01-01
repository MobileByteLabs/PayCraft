import { assertEquals } from "https://deno.land/std@0.224.0/assert/mod.ts";
import { orderAmount, orderNotes, orderPayload } from "../razorpay-order.ts";
import { razorpayCheckoutTarget } from "../razorpay-return.ts";

const product = { id: "p1", sku: "day-pass", base_price_cents: 99, base_currency: "USD" };

Deno.test("an order charges the price in the buyer's currency: country price, then base price", () => {
  assertEquals(orderAmount(product, [{ currency: "INR", amount_cents: 2900 }], "inr"), { amount: 2900, currency: "INR" });
  assertEquals(orderAmount(product, [], "USD"), { amount: 99, currency: "USD" });
});

Deno.test("a worldwide price wins when it is in that currency", () => {
  const g = { ...product, pricing_mode: "global", global_price_cents: 4900, global_currency: "INR" };
  assertEquals(orderAmount(g, [{ currency: "INR", amount_cents: 2900 }], "INR"), { amount: 4900, currency: "INR" });
});

Deno.test("no price in the currency is refused, never converted", () => {
  assertEquals("error" in orderAmount(product, [{ currency: "EUR", amount_cents: 500 }], "INR"), true);
  assertEquals("error" in orderAmount({ ...product, base_price_cents: 0 }, [], "USD"), true);
});

Deno.test("notes carry what the webhook grants from, and the receipt fits Razorpay's 40 characters", () => {
  const notes = orderNotes({ email: "a@b.co", tenantId: "t1", productId: "p1", sku: "a-very-long-sku-name-for-a-product-indeed", mode: "test", attemptId: "att1" });
  assertEquals(notes.paycraft_product_id, "p1");
  assertEquals(notes.paycraft_email, "a@b.co");
  assertEquals(notes.attempt_id, "att1");
  const body = orderPayload(2900, "INR", notes, 1798160000000);
  assertEquals(body.receipt.length <= 40, true);
  assertEquals(body.amount, 2900);
});

Deno.test("an order always pays on the pay page, even from an app with no page to return to", () => {
  const t = razorpayCheckoutTarget({
    subscriptionId: "order_ABC12345", shortUrl: "https://paycraft.mobilebytesensei.com/pay/razorpay/order_ABC12345",
    tenantId: "t1", mode: "test", keyId: "rzp_test_K", payBase: "https://paycraft.mobilebytesensei.com",
    returnUrl: null, origin: null, notes: { paycraft_plan: "day-pass" },
  });
  assertEquals(t.url, "https://paycraft.mobilebytesensei.com/pay/razorpay/order_ABC12345");
  assertEquals(t.row?.notes, { paycraft_plan: "day-pass" });
  assertEquals(t.row?.success_url, "https://paycraft.mobilebytesensei.com/pay/checkout/done?paycraft_checkout=success");
});
