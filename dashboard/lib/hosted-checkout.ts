/** One way to pay, as `/config` sends it (`products[].payment_options`) — supabase/functions/_shared/payment-options.ts. */
export interface PaymentOption {
  id: string
  via: string
  name: string
  methods: { id: string; label: string }[]
  card_brands: string[]
  international: boolean
  note: string | null
  summary: string
  recommended: boolean
  checkout: "server" | "link"
  url: string | null
}

/**
 * /pay/checkout — PayCraft's hosted checkout page.
 *
 * Any app (a website, a mobile app opening a browser tab) sends its buyer to
 *
 *   /pay/checkout?key=pk_…&sku=pro-monthly[&email=…][&return_url=https://…]
 *
 * and the page shows the plan, its price in the buyer's currency and EVERY way that app can take the payment
 * there — UPI, cards, netbanking, wallets, international cards — one row per option, the best one first.
 * The options are not decided here: `/config` computes them per product from the capability registry
 * (supabase/functions/_shared/payment-options.ts), so this page, the web SDK and the apps cannot disagree.
 *
 * This file is the pure part: turn a `/config` response into what the page renders.
 */

export interface CheckoutView {
  sku: string
  /** The app's own headline for its paid tier (paywall hero), e.g. "Status Saver Pro". */
  brand: string
  planName: string
  price: string
  /** "month", "6 months", "year"… or null for a one-time purchase. */
  period: string | null
  /** For a one-time purchase with a window: "24 hours", "3 days". */
  accessWindow: string | null
  trialDays: number
  currency: string
  features: string[]
  options: PaymentOption[]
  accent: string
  termsUrl: string | null
  privacyUrl: string | null
  supportEmail: string | null
}

const PERIODS: Record<string, string> = {
  week: "week",
  month: "month",
  quarter: "3 months",
  semiannual: "6 months",
  year: "year",
}

/** ₹99, $9.99, ¥500 — the buyer's own notation, no trailing ".00". */
export function formatPrice(amountCents: number, currency: string, locale = "en"): string {
  try {
    const f = new Intl.NumberFormat(locale, { style: "currency", currency, currencyDisplay: "narrowSymbol" })
    const digits = f.resolvedOptions().maximumFractionDigits ?? 2
    const value = amountCents / 10 ** digits
    return new Intl.NumberFormat(locale, {
      style: "currency",
      currency,
      currencyDisplay: "narrowSymbol",
      minimumFractionDigits: Number.isInteger(value) ? 0 : digits,
    }).format(value)
  } catch {
    return `${(amountCents / 100).toFixed(2)} ${currency}`
  }
}

/** 24 → "24 hours", 72 → "3 days", 168 → "7 days". */
export function windowLabel(hours: number): string {
  if (hours % 24 === 0 && hours >= 48) return `${hours / 24} days`
  return hours === 1 ? "1 hour" : `${hours} hours`
}

const HEX = /^#[0-9a-fA-F]{6}$/

// deno-lint-ignore no-explicit-any
type Json = Record<string, any>

/** The page's model for [sku], or why there is nothing to sell. */
export function buildCheckoutView(config: Json, sku: string): CheckoutView | { error: "product_not_found" | "no_price" } {
  const product = (config.products as Json[] | undefined)?.find((p) => p.sku === sku && p.active !== false)
  if (!product) return { error: "product_not_found" }
  const price = product.resolved_price as { amount_cents?: number; currency?: string } | undefined
  if (!price?.currency || typeof price.amount_cents !== "number") return { error: "no_price" }
  const paywall = (config.paywall ?? {}) as Json
  const locale = typeof config.locale === "string" ? `en-${config.locale}` : "en"
  const recurring = product.type === "subscription"
  const hours = Number(product.access_duration_hours)
  return {
    sku,
    brand: String(config.app_name || paywall.hero_title || product.display_name || sku),
    planName: String(product.display_name || sku),
    price: formatPrice(price.amount_cents, price.currency, locale),
    period: recurring ? PERIODS[String(product.interval)] ?? String(product.interval) : null,
    accessWindow: !recurring && hours > 0 ? windowLabel(hours) : null,
    trialDays: recurring && product.trial_enabled ? Number(product.trial_duration_days) || 0 : 0,
    currency: price.currency,
    features: ((paywall.value_props as unknown[]) ?? [])
      .map((v) => (typeof v === "string" ? v : String((v as Json)?.text ?? (v as Json)?.title ?? "")))
      .filter(Boolean)
      .slice(0, 6),
    options: (product.payment_options as PaymentOption[] | undefined) ?? [],
    accent: HEX.test(String(paywall.primary_color)) ? String(paywall.primary_color) : "#18181B",
    termsUrl: paywall.terms_url || null,
    privacyUrl: paywall.privacy_url || null,
    supportEmail: paywall.support_email || null,
  }
}

/** Only an https page (http on localhost) is ever offered as the way back to the app. */
export function safeReturnUrl(raw: string | null | undefined): URL | null {
  if (!raw) return null
  try {
    const u = new URL(raw)
    const local = u.hostname === "localhost" || u.hostname === "127.0.0.1"
    return u.protocol === "https:" || (u.protocol === "http:" && local) ? u : null
  } catch {
    return null
  }
}

/** Black or white, whichever reads on [hex] — the summary panel is the app's own colour. */
export function inkOn(hex: string): "#FFFFFF" | "#111111" {
  const n = parseInt(hex.slice(1), 16)
  const lin = (c: number) => {
    const s = c / 255
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4
  }
  const l = 0.2126 * lin((n >> 16) & 255) + 0.7152 * lin((n >> 8) & 255) + 0.0722 * lin(n & 255)
  return l > 0.4 ? "#111111" : "#FFFFFF"
}
