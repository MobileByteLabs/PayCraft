// supabase/functions/_shared/payment-options.ts
//
// THE capability registry: what a buyer can actually pay with through each provider, for the currency they
// are charged in and the country they are in. /config computes one list per product from it
// (`products[].payment_options`), so the hosted checkout page, the web SDK and the apps all show the same
// options instead of each hardcoding two providers.
//
// It depends on the CURRENCY, not only on the provider: Razorpay offers UPI, netbanking and Indian wallets
// for INR only — a buyer charged in USD gets international cards and nothing else — so listing "UPI" to a
// buyer in London would be a promise the provider's page then breaks.
//
// UPI is its own option (`upi`), processed by Razorpay: where Razorpay can open a per-customer checkout in
// INR, the buyer is offered "UPI" as a first-class way to pay, and the Razorpay option lists the rest.
//
// Adding a provider = one entry in CAPABILITIES. Nothing else needs to learn its name.

export interface PaymentMethod {
  /** Stable id: upi · card · netbanking · wallet · apple_pay · google_pay · paypal · bank_transfer · mobile_money · qr · crypto */
  id: string
  label: string
}

export interface PaymentOption {
  /** What to send as `provider` to checkout-initiate (or the key of the payment link). */
  id: string
  /** The provider that processes the payment (`razorpay` for the `upi` option). */
  via: string
  name: string
  methods: PaymentMethod[]
  card_brands: string[]
  /** Takes cards issued outside the buyer's country. */
  international: boolean
  note: string | null
  /** The methods as one phrase, for a single-line row. */
  summary: string
  recommended: boolean
  /** `server` = ask checkout-initiate for a per-customer page; `link` = open `url`. */
  checkout: "server" | "link"
  url: string | null
}

interface Offer {
  methods: PaymentMethod[]
  brands: string[]
  international: boolean
  note: string | null
}

const M = {
  upi: { id: "upi", label: "UPI" },
  card: { id: "card", label: "Cards" },
  netbanking: { id: "netbanking", label: "Netbanking" },
  wallet: { id: "wallet", label: "Wallets" },
  applePay: { id: "apple_pay", label: "Apple Pay" },
  googlePay: { id: "google_pay", label: "Google Pay" },
  paypal: { id: "paypal", label: "PayPal" },
  bank: { id: "bank_transfer", label: "Bank transfer" },
  mobileMoney: { id: "mobile_money", label: "Mobile money" },
  qr: { id: "qr", label: "QR code" },
  crypto: { id: "crypto", label: "Bitcoin" },
} as const

const INTL_CARDS = ["Visa", "Mastercard", "American Express"]
const only = (currencies: string[], offer: Offer) => (cur: string): Offer | null => currencies.includes(cur) ? offer : null

/** provider → display name + what it offers for a currency (null = it cannot charge that currency). */
const CAPABILITIES: Record<string, { name: string; offer: (currency: string) => Offer | null }> = {
  stripe: {
    name: "Stripe",
    offer: () => ({
      methods: [M.card, M.applePay, M.googlePay],
      brands: INTL_CARDS,
      international: true,
      note: "Apple Pay and Google Pay on supported devices.",
    }),
  },
  razorpay: {
    name: "Razorpay",
    offer: (cur) =>
      cur === "INR"
        ? {
          methods: [M.upi, M.card, M.netbanking, M.wallet],
          brands: ["Visa", "Mastercard", "RuPay"],
          international: false,
          note: null,
        }
        : { methods: [M.card], brands: ["Visa", "Mastercard"], international: true, note: "International cards." },
  },
  cashfree: {
    name: "Cashfree",
    offer: only(["INR"], {
      methods: [M.upi, M.card, M.netbanking, M.wallet],
      brands: ["Visa", "Mastercard", "RuPay"],
      international: false,
      note: null,
    }),
  },
  paypal: {
    name: "PayPal",
    offer: () => ({ methods: [M.paypal, M.card], brands: INTL_CARDS, international: true, note: null }),
  },
  paddle: {
    name: "Paddle",
    offer: () => ({
      methods: [M.card, M.paypal, M.applePay, M.googlePay],
      brands: INTL_CARDS,
      international: true,
      note: null,
    }),
  },
  lemonsqueezy: {
    name: "Lemon Squeezy",
    offer: () => ({ methods: [M.card, M.paypal], brands: INTL_CARDS, international: true, note: null }),
  },
  paystack: {
    name: "Paystack",
    offer: (cur) =>
      ["NGN", "GHS", "ZAR", "KES", "USD"].includes(cur)
        ? {
          methods: cur === "GHS" || cur === "KES" ? [M.card, M.bank, M.mobileMoney] : [M.card, M.bank],
          brands: ["Visa", "Mastercard", "Verve"],
          international: cur === "USD",
          note: null,
        }
        : null,
  },
  flutterwave: {
    name: "Flutterwave",
    offer: () => ({
      methods: [M.card, M.bank, M.mobileMoney],
      brands: ["Visa", "Mastercard", "Verve"],
      international: true,
      note: null,
    }),
  },
  midtrans: {
    name: "Midtrans",
    offer: only(["IDR"], {
      methods: [M.qr, M.wallet, M.bank, M.card],
      brands: ["Visa", "Mastercard", "JCB"],
      international: false,
      note: "QRIS works with any Indonesian banking or wallet app.",
    }),
  },
  btcpay: {
    name: "BTCPay",
    offer: () => ({ methods: [M.crypto], brands: [], international: true, note: "Paid from any Bitcoin wallet." }),
  },
}

/** The providers checkout-initiate can open a per-customer page for (everything else pays through a link). */
export const SERVER_CHECKOUT = new Set(["stripe", "razorpay", "upi", "sandbox"])

/** "UPI, cards & netbanking" — the methods as one phrase. */
export function methodSummary(methods: PaymentMethod[]): string {
  // Generic words go lowercase mid-phrase; names (UPI, PayPal, Apple Pay, Bitcoin) keep their capitals.
  const generic = new Set(["card", "netbanking", "wallet", "bank_transfer", "mobile_money", "qr"])
  const labels = methods.map((m, i) => (i > 0 && generic.has(m.id) ? m.label.toLowerCase() : m.label))
  if (labels.length <= 1) return labels[0] ?? ""
  return `${labels.slice(0, -1).join(", ")} & ${labels[labels.length - 1]}`
}

export interface ChargeableProvider {
  /** The provider id as stored (`stripe`, `razorpay`, …). */
  provider: string
  /** A per-customer checkout exists for this product (stripe always; razorpay for subscriptions). */
  server: boolean
  /** The provider-hosted payment link for this product + currency, when there is one. */
  url: string | null
}

/**
 * Every way to pay, in the order to show them: the tenant's routing order, except that a buyer in India
 * paying INR sees UPI first. [providers] are the ones that can charge THIS product in [currency].
 */
export function paymentOptions(i: {
  providers: ChargeableProvider[]
  currency: string
  country: string | null
  /** Test mode: add PayCraft's own test payment (the sandbox), which needs no provider account. */
  sandbox?: boolean
}): PaymentOption[] {
  const cur = i.currency.toUpperCase()
  const out: PaymentOption[] = []
  for (const p of i.providers) {
    const cap = CAPABILITIES[p.provider]
    const offer = cap?.offer(cur)
    if (!offer || (!p.server && !p.url)) continue
    // UPI stands on its own where Razorpay can open the checkout for it; Razorpay then lists the rest.
    const splitUpi = p.provider === "razorpay" && p.server && offer.methods.some((m) => m.id === "upi")
    if (splitUpi) {
      out.push({
        id: "upi",
        via: "razorpay",
        name: "UPI",
        methods: [M.upi],
        card_brands: [],
        international: false,
        note: "Pay with any UPI app.",
        summary: "UPI",
        recommended: false,
        checkout: "server",
        url: null,
      })
    }
    const methods = splitUpi ? offer.methods.filter((m) => m.id !== "upi") : offer.methods
    out.push({
      id: p.provider,
      via: p.provider,
      name: cap.name,
      methods,
      card_brands: offer.brands,
      international: offer.international,
      note: offer.note,
      summary: methodSummary(methods),
      recommended: false,
      checkout: p.server ? "server" : "link",
      url: p.server ? null : p.url,
    })
  }
  // India paying rupees: UPI is how most people pay, so it leads whatever the routing order says.
  // The same goes for a provider whose page includes UPI when there is no separate UPI option.
  if (i.country === "IN" && cur === "INR") {
    const rank = (o: PaymentOption) => (o.id === "upi" ? 0 : o.methods.some((m) => m.id === "upi") ? 1 : 2)
    out.sort((a, b) => rank(a) - rank(b))
  }
  // Last, and never the recommended one while a real provider's test mode is there: existing test flows keep
  // opening the provider they always did. With no provider at all it is the only option, so it leads.
  if (i.sandbox) {
    out.push({
      id: "sandbox", via: "sandbox", name: "Test payment", methods: [], card_brands: [], international: true,
      note: "PayCraft sandbox. You choose the outcome; no money moves.", summary: "PayCraft sandbox",
      recommended: false, checkout: "server", url: null,
    })
  }
  if (out[0]) out[0].recommended = true
  return out
}
