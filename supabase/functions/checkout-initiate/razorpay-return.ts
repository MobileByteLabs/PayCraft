/**
 * Where a Razorpay subscription checkout sends the buyer, so they come BACK to the site afterwards.
 *
 * Razorpay's hosted subscription page (`short_url`) cannot redirect: a buyer who paid on it stayed on
 * razorpay.com (ReelExport, user-reported 2026-11-13). Stripe returns buyers through `success_url`
 * (stripe-session.ts#returnUrls). The Razorpay lane now mirrors that:
 *
 *   valid return_url → `{payBase}/pay/razorpay/{subscription_id}` — PayCraft's pay page opens Razorpay
 *                      Checkout over the subscription and redirects to the SAME tagged URLs Stripe uses
 *                      (`paycraft_checkout=success|cancel`), read from the row stored here.
 *   no / invalid     → the hosted `short_url`, exactly as before (KMP apps send no return_url).
 *
 * The return URL lives only in `razorpay_checkout_returns` (migration 192), never in the link — the pay
 * page cannot be turned into a redirect to someone else's site by editing a query string.
 */
import { returnUrls } from "./stripe-session.ts";

export interface RazorpayReturnRow {
  subscription_id: string;
  tenant_id: string;
  mode: "live" | "test";
  key_id: string;
  success_url: string;
  cancel_url: string;
  short_url: string;
  email: string | null;
  product_name: string | null;
  /** `upi` = the pay page shows UPI only (migration 251); null = every method Razorpay offers. */
  method: string | null;
  /** For an order: the notes the pay page hands Razorpay Checkout, so the captured payment carries them. */
  notes: Record<string, string> | null;
  /** Minor units the first payment authorises, for the pay page's direct UPI QR (migration 256). */
  amount: number | null;
  /** The buyer's phone in E.164, when the checkout page collected it (migration 256). */
  contact: string | null;
}

/** A phone number as Razorpay takes it: E.164, a bare 10-digit number read as Indian. Null when it is not one. */
export function e164(raw: string | null | undefined): string | null {
  const d = String(raw ?? "").replace(/[^\d+]/g, "");
  const n = /^[6-9]\d{9}$/.test(d) ? `+91${d}` : d.startsWith("+") ? d : d.length > 10 ? `+${d}` : "";
  return /^\+[1-9]\d{7,14}$/.test(n) ? n : null;
}

/** What a subscription's first UPI authorisation is for: Razorpay's Rs 5 when billing starts later, else the plan. */
export function upiAuthAmount(planAmount: number | null, trialDays: number): number | null {
  if (trialDays > 0) return 500;
  return planAmount && planAmount > 0 ? planAmount : null;
}

// A subscription (sub_…) or, for a one-time product, an order (order_…) — migration 252.
const SUB_ID = /^(sub|order)_[A-Za-z0-9]{6,40}$/;

export function razorpayCheckoutTarget(i: {
  subscriptionId: string;
  shortUrl: string;
  tenantId: string;
  mode: "live" | "test";
  keyId: string;
  payBase: string;
  returnUrl: string | null;
  origin: string | null;
  email?: string | null;
  productName?: string | null;
  method?: string | null;
  notes?: Record<string, string> | null;
  amount?: number | null;
  contact?: string | null;
}): { url: string; row: RazorpayReturnRow | null } {
  const hosted = { url: i.shortUrl, row: null };
  if (!SUB_ID.test(i.subscriptionId)) return hosted;
  const base = i.payBase.replace(/\/+$/, "");
  let back = returnUrls(i.returnUrl, i.origin);
  // A restricted method only exists on the pay page (Razorpay's hosted short_url shows every method), so a
  // caller with no page to return to — an app — ends on PayCraft's own result page instead.
  // An order has no hosted page of its own at all, so it always pays here.
  const isOrder = i.subscriptionId.startsWith("order_");
  if ("error" in back && (i.method || isOrder)) {
    back = { success: `${base}/pay/checkout/done?paycraft_checkout=success`, cancel: `${base}/pay/checkout/done?paycraft_checkout=cancel` };
  }
  if ("error" in back) return hosted;
  return {
    url: `${base}/pay/razorpay/${i.subscriptionId}`,
    row: {
      subscription_id: i.subscriptionId,
      tenant_id: i.tenantId,
      mode: i.mode,
      key_id: i.keyId,
      success_url: back.success,
      cancel_url: back.cancel,
      short_url: i.shortUrl,
      email: i.email ?? null,
      product_name: i.productName ?? null,
      method: i.method ?? null,
      notes: i.notes ?? null,
      amount: i.amount ?? null,
      contact: e164(i.contact),
    },
  };
}
