// supabase/functions/_shared/failure-reason.ts
//
// A failed purchase attempt's (error_class, error_code) → why it failed, in words, and whose problem it is.
// Alerts used to say "1 payment declined — Reasons: query_3": every failure was a "decline" and the cause was a
// raw store code. Most were not declines (Google Play billing unavailable on the buyer's phone, a network
// error), so the alert sent the reader after the wrong problem. Pure — the alert engine calls it.

/**
 * Whose problem it is:
 * declined — the bank, card or store refused the money · store — the store can't sell on the buyer's phone ·
 * network — a connection failed · buyer — the buyer backed out · setup — the app's products or store
 * configuration · server — PayCraft or the app failed · unknown — not recognised.
 */
export type FailureCause = "declined" | "store" | "network" | "buyer" | "setup" | "server" | "unknown"

export interface FailureReason {
  cause: FailureCause
  /** What happened, for a person: "Google Play billing isn't available on the buyer's phone". */
  text: string
  /** What to do about it, when there is something to do. */
  fix?: string
}

export const CAUSE_LABEL: Record<FailureCause, string> = {
  declined: "payment refused",
  store: "store unavailable on the buyer's phone",
  network: "network error",
  buyer: "buyer backed out",
  setup: "app or store setup",
  server: "server error",
  unknown: "unrecognised error",
}

type Entry = Omit<FailureReason, "text"> & { text: string }

// Google Play Billing response codes (BillingClient.BillingResponseCode). The SDK reports `<step>_<code>`.
const PLAY: Record<string, Entry> = {
  "-3": { cause: "network", text: "Google Play timed out" },
  "-2": { cause: "store", text: "Google Play on the buyer's phone doesn't support subscriptions" },
  "-1": { cause: "network", text: "the connection to Google Play's billing service dropped" },
  "1": { cause: "buyer", text: "the buyer cancelled in Google Play" },
  "2": { cause: "network", text: "Google Play couldn't be reached (no connection)" },
  "3": {
    cause: "store",
    text: "Google Play billing isn't available on the buyer's phone",
    fix: "Nothing to fix on our side: usually the buyer's Play account country can't buy in-app, the Play Store " +
      "is signed out or outdated, or the phone has no Google Play services.",
  },
  "4": {
    cause: "setup",
    text: "Google Play says this plan can't be bought",
    fix: "Check the plan is active in Play Console and available in the buyer's country.",
  },
  "5": {
    cause: "setup",
    text: "Google Play rejected the purchase request as misconfigured (developer error)",
    fix: "Check the plan's base plan and offer in Play Console, and that the app is signed with the Play key.",
  },
  "6": { cause: "unknown", text: "Google Play returned a general error" },
  "7": {
    cause: "buyer",
    text: "the buyer already owns this plan",
    fix: "Restore purchases should grant it; if it keeps happening, check the purchase was registered.",
  },
  "8": { cause: "setup", text: "Google Play says the buyer doesn't own the item being finished" },
  "12": { cause: "network", text: "a network error between the buyer's phone and Google Play" },
}

const PLAY_STEP: Record<string, string> = {
  connect: "while connecting to Google Play",
  query: "while loading the plan",
  launch: "when opening the payment sheet",
  purchase: "during payment",
}

// Google: BILLING_UNAVAILABLE during the payment itself includes Google failing to charge the payment method.
const PLAY_PURCHASE_3: Entry = {
  cause: "declined",
  text: "Google Play couldn't charge the buyer",
  fix: "Nothing to fix on our side: Google refused the buyer's payment method, or purchases are blocked on " +
    "their Play account.",
}

// Card / bank decline codes (Stripe's decline_code, also used by other card processors).
const DECLINES: Record<string, string> = {
  card_declined: "the bank declined the card",
  generic_decline: "the bank declined the card",
  do_not_honor: "the bank declined the card",
  insufficient_funds: "the card has insufficient funds",
  expired_card: "the card has expired",
  incorrect_cvc: "the card's security code was wrong",
  incorrect_number: "the card number was wrong",
  invalid_cvc: "the card's security code was wrong",
  invalid_expiry_month: "the card's expiry date was wrong",
  invalid_expiry_year: "the card's expiry date was wrong",
  authentication_required: "the bank asked for 3-D Secure and it wasn't completed",
  lost_card: "the bank reported the card lost",
  stolen_card: "the bank reported the card stolen",
  pickup_card: "the bank asked for the card to be retained",
  fraudulent: "the payment was blocked as likely fraud",
  card_not_supported: "the card doesn't support this kind of payment",
  currency_not_supported: "the card can't pay in this currency",
  card_velocity_exceeded: "the card hit its spending limit",
  withdrawal_count_limit_exceeded: "the card hit its spending limit",
  transaction_not_allowed: "the bank doesn't allow this kind of payment on the card",
}

const CODES: Record<string, Entry> = {
  product_not_found: {
    cause: "setup",
    text: "the plan isn't available from the store on the buyer's phone",
    fix: "Check the plan is published and active in the store and offered in the buyer's country. Installs not " +
      "from the store (side-loaded or test builds) also see this.",
  },
  no_offer: {
    cause: "setup",
    text: "the plan has no offer this buyer can take in the store",
    fix: "Check the base plan has an active offer for new buyers.",
  },
  not_from_play: { cause: "store", text: "the app wasn't installed from Google Play, so Play won't sell in it" },
  timeout: { cause: "network", text: "the store didn't answer in time" },
  no_activity: { cause: "server", text: "the app had no screen to open the payment sheet on", fix: "An app bug — report it with the app version." },
  store_cancelled: { cause: "buyer", text: "the buyer closed the store's payment sheet without paying" },
  checkout_abandon: { cause: "buyer", text: "the buyer left checkout" },
  internal_error: { cause: "server", text: "PayCraft couldn't start checkout", fix: "Look at the checkout-initiate function logs." },
  processing_error: {
    cause: "server",
    text: "PayCraft couldn't process the provider's message",
    fix: "Look at the webhook function logs; paid buyers may be waiting for access.",
  },
  handler_failed: {
    cause: "server",
    text: "PayCraft couldn't apply the provider's update",
    fix: "Look at the webhook function logs; paid buyers may be waiting for access.",
  },
  offer_not_usable: { cause: "setup", text: "the discount couldn't be applied at checkout, so the buyer was sent at full price" },
  os_refused: {
    cause: "server",
    text: "the phone wouldn't open the payment page in a browser",
    fix: "The device refused to open the checkout URL — no default browser or an OS restriction. A spike right " +
      "after a release usually means a build regressed opening links (SDK ≥ 3.0.20 fixed the iOS case that was " +
      "silently killing every Stripe checkout).",
  },
}

const OUTCOMES: Record<string, Entry> = {
  failed: { cause: "declined", text: "the payment failed at the provider" },
  declined: { cause: "declined", text: "the provider declined the payment" },
  expired: { cause: "buyer", text: "the checkout expired before the buyer paid" },
  cancelled: { cause: "buyer", text: "the buyer cancelled checkout" },
  canceled: { cause: "buyer", text: "the buyer cancelled checkout" },
}

const PROVIDER_NAMES: Record<string, string> = {
  google_play: "Google Play",
  app_store: "App Store",
  stripe: "Stripe",
  razorpay: "Razorpay",
  cashfree: "Cashfree",
  paddle: "Paddle",
}
const providerName = (p: string) => PROVIDER_NAMES[p] ?? p.replace(/_/g, " ")

/** Why one failure happened. `errorCode` wins over `errorClass`; anything unknown says so, with its codes. */
export function failureReason(errorClass: string | null | undefined, errorCode: string | null | undefined): FailureReason {
  const code = errorCode?.trim() || null
  const cls = errorClass?.trim() || null

  const play = code?.match(/^(connect|query|launch|purchase)_(-?\d+)$/)
  if (play) {
    const [, step, n] = play
    const e = step === "purchase" && n === "3" ? PLAY_PURCHASE_3 : PLAY[n]
    if (e) return { ...e, text: `${capitalise(e.text)} ${PLAY_STEP[step]}` }
    return { cause: "unknown", text: `Google Play returned code ${n} ${PLAY_STEP[step]}` }
  }
  if (code && DECLINES[code]) return { cause: "declined", text: capitalise(DECLINES[code]) }
  // Stripe's decline_code `processing_error` is the card network's, not PayCraft's (same word, other meaning).
  if (code === "processing_error" && /_(failed|declined)$/.test(cls ?? "")) {
    return { cause: "declined", text: "The card network had an error processing the card" }
  }
  if (code && CODES[code]) return withText(CODES[code])

  const signature = (code ?? cls)?.match(/^([a-z_]+)_signature$/)
  if (signature || cls === "signature") {
    const who = signature ? providerName(signature[1]) : "the provider"
    return {
      cause: "setup",
      text: `A webhook from ${who} was refused: its signature didn't verify`,
      fix: `The webhook secret saved in PayCraft doesn't match the one at ${who}; buyers are charged but can't be granted.`,
    }
  }
  if (cls === "reconcile_failed") {
    return {
      cause: "server",
      text: `A ${code ? providerName(code) + " " : ""}purchase couldn't be matched to an entitlement`,
      fix: "Check the buyer's purchase in the dashboard; they may have paid without access.",
    }
  }
  const init = cls?.match(/^([a-z_]+)_init$/)
  if (init) {
    return {
      cause: "server",
      text: `${providerName(init[1])} checkout couldn't be started${code ? ` (${code})` : ""}`,
      fix: "Look at the checkout-initiate function logs and the provider's API keys.",
    }
  }
  const outcome = cls?.match(/^([a-z]+(?:_[a-z]+)?)_(failed|declined|expired|cancelled|canceled)$/)
  if (outcome) return withText(OUTCOMES[outcome[2]], `${providerName(outcome[1])}: `)

  const store = cls?.match(/^store_(connect|query|launch|purchase)$/)
  if (store) return { cause: "unknown", text: `The store failed ${PLAY_STEP[store[1]]}` }

  return { cause: "unknown", text: `Unrecognised failure (${[cls, code].filter(Boolean).join(" / ") || "no code"})` }
}

/** A class-only summary for alerts that only know the class ("store_query" → "the store failed while loading the plan"). */
export function failureClassText(errorClass: string): string {
  return failureReason(errorClass, null).text
}

/** "BT" → "Bhutan"; an unknown code stays as it is. */
export function countryName(code: string): string {
  try {
    return new Intl.DisplayNames(["en"], { type: "region" }).of(code.toUpperCase()) ?? code
  } catch {
    return code
  }
}

function withText(e: Entry, prefix = ""): FailureReason {
  return { ...e, text: prefix ? `${prefix}${e.text}` : capitalise(e.text) }
}

function capitalise(s: string): string {
  return s.charAt(0).toUpperCase() + s.slice(1)
}
