import { createClient as createServiceClient } from "@supabase/supabase-js"

/**
 * /pay/razorpay/{subscription_id} — brings a Razorpay subscription buyer BACK to the site.
 *
 * Razorpay's hosted subscription page (short_url) cannot redirect: a ReelExport buyer who paid stayed on
 * razorpay.com (2026-11-13). Stripe returns buyers through success_url. checkout-initiate now stores the
 * validated return URLs in `razorpay_checkout_returns` (migration 192) and sends the buyer here; this page
 * opens Razorpay Checkout over the subscription and redirects to the STORED success / cancel URL — the same
 * `paycraft_checkout=success|cancel` URLs Stripe uses, so a site handles both providers' returns alike.
 * Nothing in the link decides where the buyer goes.
 */
export interface RazorpayReturnRow {
  subscription_id: string
  tenant_id: string
  mode: "live" | "test"
  key_id: string
  success_url: string
  cancel_url: string
  short_url: string
  email: string | null
  product_name: string | null
  /** The method the buyer already chose — upi · card · netbanking · wallet (migrations 251, 258); null = every method. */
  method?: string | null
  /** For an order: notes for Razorpay Checkout, so the captured payment carries what the webhook grants from. */
  notes?: Record<string, string> | null
  /** Minor units the first payment authorises, and the buyer's phone — for the direct UPI QR (migration 256). */
  amount?: number | null
  contact?: string | null
}

/**
 * The form Razorpay's payment-create call takes to start ONE UPI payment and hand back its `upi://` link —
 * the same call razorpay.js makes for UPI Intent. The page draws that link as a QR (and, on a phone, opens it),
 * so the buyer scans at once instead of first picking "UPI" from Razorpay Checkout's list.
 * A subscription authorises a UPI Autopay mandate (`recurring`); an order is a plain payment and carries the
 * notes the webhook grants from.
 */
export function upiPaymentForm(i: {
  key: string
  id: string
  amount: number
  email: string
  contact: string
  notes?: Record<string, string> | null
}): Record<string, string> {
  const order = i.id.startsWith("order_")
  return {
    key_id: i.key,
    amount: String(i.amount),
    currency: "INR",
    method: "upi",
    "upi[flow]": "intent",
    "_[flow]": "intent",
    "_[upiqr]": "1",
    email: i.email,
    contact: i.contact,
    ...(order
      ? { order_id: i.id, ...Object.fromEntries(Object.entries(i.notes ?? {}).map(([k, v]) => [`notes[${k}]`, v])) }
      : { subscription_id: i.id, recurring: "1", "upi[type]": "recurring" }),
  }
}

/** What one poll of Razorpay's payment-status URL means. */
export function upiStatus(body: unknown): "paid" | "failed" | "waiting" {
  const b = (body ?? {}) as Record<string, unknown>
  if (typeof b.razorpay_payment_id === "string") return "paid"
  if (b.error) return "failed"
  return "waiting"
}

// A subscription (sub_…) or, for a one-time product, an order (order_…) — migration 252.
const SUB_ID = /^(sub|order)_[A-Za-z0-9]{6,40}$/

export function isSubscriptionId(id: string): boolean {
  return SUB_ID.test(id)
}

const httpUrl = (u: string, fallback: string) => (/^https?:\/\//.test(u) ? u : fallback)

const METHOD_NAMES: Record<string, string> = { upi: "Pay with UPI", card: "Pay by card", netbanking: "Pay by netbanking", wallet: "Pay with a wallet" }

/** What the page hands Razorpay Checkout, plus where to send the buyer after. */
export function checkoutOptionsFor(row: RazorpayReturnRow) {
  return {
    key: row.key_id,
    // Razorpay Checkout takes one or the other: a subscription to authorise, or an order to pay.
    target: row.subscription_id.startsWith("order_")
      ? { order_id: row.subscription_id, ...(row.notes ? { notes: row.notes } : {}) }
      : { subscription_id: row.subscription_id },
    oneTime: row.subscription_id.startsWith("order_"),
    description: row.product_name ?? "",
    // Razorpay opens straight on `method` only when email and contact are both prefilled.
    prefill: {
      ...(row.email ? { email: row.email } : {}),
      ...(row.contact ? { contact: row.contact } : {}),
      ...(row.method && row.email && row.contact ? { method: row.method } : {}),
    },
    // Belt and braces: the table already refuses non-http urls (192). Fall back to Razorpay's own page.
    successUrl: httpUrl(row.success_url, row.short_url),
    cancelUrl: httpUrl(row.cancel_url, row.short_url),
    shortUrl: row.short_url,
    // Razorpay Checkout's own method configuration: one block holding the chosen method, defaults hidden.
    // Everything the page needs to start the UPI payment itself; null = open Razorpay Checkout instead.
    upiDirect: row.method === "upi" && row.amount && row.email
      ? { id: row.subscription_id, amount: row.amount, email: row.email, contact: row.contact ?? null, notes: row.notes ?? null }
      : null,
    display: row.method
      ? {
        blocks: { chosen: { name: METHOD_NAMES[row.method] ?? "Pay", instruments: [{ method: row.method }] } },
        sequence: ["block.chosen"],
        preferences: { show_default_blocks: false },
      }
      : null,
  }
}

/** Server-only: the stored return for [id], or null (unknown, malformed, or older than 7 days). */
export async function loadRazorpayReturn(id: string): Promise<RazorpayReturnRow | null> {
  if (!isSubscriptionId(id)) return null
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY
  if (!url || !key) return null
  const db = createServiceClient(url, key, { auth: { persistSession: false, autoRefreshToken: false } })
  const since = new Date(Date.now() - 7 * 86_400_000).toISOString()
  const { data } = await db
    .from("razorpay_checkout_returns")
    .select("subscription_id, tenant_id, mode, key_id, success_url, cancel_url, short_url, email, product_name, method, notes, amount, contact")
    .eq("subscription_id", id)
    .gte("created_at", since)
    .maybeSingle()
  return (data as RazorpayReturnRow | null) ?? null
}
