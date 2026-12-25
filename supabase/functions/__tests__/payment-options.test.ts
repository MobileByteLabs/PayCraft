import { assertEquals } from "https://deno.land/std@0.177.0/testing/asserts.ts";
import { methodSummary, paymentOptions } from "../_shared/payment-options.ts";

const server = (provider: string) => ({ provider, server: true, url: null });
const link = (provider: string, url = "https://pay.example/l") => ({ provider, server: false, url });
const ids = (o: { id: string }[]) => o.map((x) => x.id);

Deno.test("India paying INR: UPI leads, Razorpay lists the rest, Stripe follows", () => {
  const o = paymentOptions({ providers: [server("stripe"), server("razorpay")], currency: "INR", country: "IN" });
  assertEquals(ids(o), ["upi", "stripe", "razorpay"]);
  assertEquals(o[0].via, "razorpay");
  assertEquals(o[0].recommended, true);
  assertEquals(o.filter((x) => x.recommended).length, 1);
  const rzp = o.find((x) => x.id === "razorpay")!;
  assertEquals(ids(rzp.methods), ["card", "netbanking", "wallet"]); // UPI moved to its own option
});

Deno.test("INR outside India keeps the tenant's routing order", () => {
  const o = paymentOptions({ providers: [server("stripe"), server("razorpay")], currency: "INR", country: "GB" });
  assertEquals(ids(o), ["stripe", "upi", "razorpay"]);
  assertEquals(o[0].recommended, true);
});

Deno.test("a buyer charged in USD is never offered UPI", () => {
  const o = paymentOptions({ providers: [server("razorpay"), server("stripe")], currency: "USD", country: "US" });
  assertEquals(ids(o), ["razorpay", "stripe"]);
  assertEquals(ids(o[0].methods), ["card"]);
  assertEquals(o[0].international, true);
});

Deno.test("Razorpay through a payment link keeps UPI inside it (no per-customer checkout to restrict)", () => {
  const o = paymentOptions({ providers: [link("razorpay")], currency: "INR", country: "IN" });
  assertEquals(ids(o), ["razorpay"]);
  assertEquals(ids(o[0].methods), ["upi", "card", "netbanking", "wallet"]);
  assertEquals(o[0].checkout, "link");
  assertEquals(o[0].url, "https://pay.example/l");
});

Deno.test("a provider that cannot charge the currency, or is unknown, or has no way in, is dropped", () => {
  const o = paymentOptions({
    providers: [server("cashfree"), link("midtrans"), link("mystery"), { provider: "paypal", server: false, url: null }],
    currency: "USD",
    country: "US",
  });
  assertEquals(o, []);
});

Deno.test("methodSummary reads as one phrase", () => {
  assertEquals(methodSummary([{ id: "upi", label: "UPI" }]), "UPI");
  assertEquals(
    methodSummary([{ id: "card", label: "Cards" }, { id: "netbanking", label: "Netbanking" }, { id: "wallet", label: "Wallets" }]),
    "Cards, netbanking & wallets",
  );
});

Deno.test("India paying INR with only a Razorpay link: the option that includes UPI leads", () => {
  const o = paymentOptions({ providers: [server("stripe"), link("razorpay")], currency: "INR", country: "IN" });
  assertEquals(ids(o), ["razorpay", "stripe"]);
  assertEquals(o[0].recommended, true);
});
