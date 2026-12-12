// Failure reasons in alerts (migration 229): a failed attempt's class + code → its cause in words, and the hourly
// digest that used to call every failure "declined" with a raw store code (Reels Downloader, 2026-11-29:
// "1 payment declined — Reasons: query_3" was Google Play billing unavailable on a buyer's phone in Bhutan).
// Run: deno test -A supabase/functions/__tests__/failure-reason.test.ts
import { assert, assertEquals, assertStringIncludes } from "https://deno.land/std@0.224.0/assert/mod.ts"
import { countryName, failureClassText, failureReason } from "../_shared/failure-reason.ts"
import { digestDraft, explainReasons } from "../attempt-alerts/engine.ts"

const NOW = new Date("2026-11-29T18:13:00.000Z")
const T = "11111111-1111-4111-8111-111111111111"

Deno.test("Play codes: what happened, at which step, and whose problem it is", () => {
  const q3 = failureReason("store_query", "query_3")
  assertEquals(q3.cause, "store")
  assertEquals(q3.text, "Google Play billing isn't available on the buyer's phone while loading the plan")
  assert(q3.fix)

  assertEquals(failureReason("store_connect", "connect_3").cause, "store")
  assertEquals(failureReason("store_query", "query_12").cause, "network")
  assertEquals(failureReason("store_purchase", "purchase_1").cause, "buyer")
  assertEquals(failureReason("store_purchase", "purchase_5").cause, "setup")
  // BILLING_UNAVAILABLE during the payment includes Google refusing the payment method: a decline.
  assertEquals(failureReason("store_purchase", "purchase_3").cause, "declined")
  assertEquals(failureReason("store_launch", "launch_-1").text, "The connection to Google Play's billing service dropped when opening the payment sheet")
  assertEquals(failureReason("store_query", "query_99").cause, "unknown")
})

Deno.test("catalog, card declines, server errors and signatures", () => {
  assertEquals(failureReason("catalog", "product_not_found").cause, "setup")
  assertEquals(failureReason("stripe_failed", "insufficient_funds"), { cause: "declined", text: "The card has insufficient funds" })
  // Stripe's decline_code processing_error is the card network's; PayCraft's own is a server failure.
  assertEquals(failureReason("stripe_failed", "processing_error").cause, "declined")
  assertEquals(failureReason("razorpay_webhook", "processing_error").cause, "server")
  assertEquals(failureReason("signature", "stripe_signature").cause, "setup")
  assertStringIncludes(failureReason("signature", "stripe_signature").text, "Stripe")
  assertEquals(failureReason("stripe_init", "internal_error").cause, "server")
  assertEquals(failureReason("stripe_expired", null).cause, "buyer")
  assertEquals(failureReason("reconcile_failed", "google_play").cause, "server")
  // url_open / os_refused: the device refused to open the checkout page (the iOS bug SDK 3.0.20 fixed).
  const urlOpen = failureReason("url_open", "os_refused")
  assertEquals(urlOpen.cause, "server")
  assertStringIncludes(urlOpen.text, "wouldn't open the payment page")
  assert(urlOpen.fix !== undefined)
  assertEquals(failureReason(null, null), { cause: "unknown", text: "Unrecognised failure (no code)" })
  assertEquals(failureClassText("store_query"), "The store failed while loading the plan")
})

Deno.test("country codes read as names", () => {
  assertEquals(countryName("BT"), "Bhutan")
  assertEquals(countryName("us"), "United States")
})

const row = (reasons: unknown[], count = 1) => ({
  tenant_id: T,
  count,
  window_start: "2026-11-29T17:00:00Z",
  window_end: "2026-11-29T18:00:00Z",
  by_provider: { google_play: count },
  by_plan: { pro_monthly: count },
  top_codes: {},
  reasons,
})

Deno.test("digest: a store error is a failure, not a decline, and says why and where", () => {
  const d = digestDraft("decline_digest", row([
    { error_class: "store_query", error_code: "query_3", provider: "google_play", count: 1, countries: ["BT"] },
  ]), NOW)
  assertEquals(d.title, "1 payment failed between 17:00 and 18:00 UTC: Google Play billing isn't available on the buyer's phone while loading the plan")
  assertStringIncludes(d.body, "Why:")
  assertStringIncludes(d.body, "1 × Google Play billing isn't available on the buyer's phone while loading the plan (store unavailable on the buyer's phone) — Bhutan [query_3]")
  assertStringIncludes(d.body, "Nothing to fix on our side")
  assertStringIncludes(d.body, "By plan: pro_monthly 1")
})

Deno.test("digest: only real refusals are called declined", () => {
  const d = digestDraft("decline_digest", row([
    { error_class: "stripe_failed", error_code: "card_declined", provider: "stripe", count: 2, countries: ["IN"] },
  ], 2), NOW)
  assert(d.title.startsWith("2 payments declined between 17:00 and 18:00 UTC: The bank declined the card"))
  const mixed = digestDraft("decline_digest", row([
    { error_class: "stripe_failed", error_code: "card_declined", provider: "stripe", count: 1, countries: [] },
    { error_class: "store_query", error_code: "query_12", provider: "google_play", count: 1, countries: ["US"] },
  ], 2), NOW)
  assert(mixed.title.startsWith("2 payments failed"))
})

Deno.test("digest: abandons explain too; a summary without reasons keeps the raw codes", () => {
  const a = digestDraft("abandon_digest", row([
    { error_class: null, error_code: "store_cancelled", provider: "google_play", count: 3, countries: ["NG"] },
  ], 3), NOW)
  assertEquals(a.title, "3 checkouts abandoned between 17:00 and 18:00 UTC")
  assertStringIncludes(a.body, "The buyer closed the store's payment sheet without paying")
  const legacy = digestDraft("decline_digest", { ...row([]), reasons: undefined, top_codes: { query_3: 1 } }, NOW)
  assertStringIncludes(legacy.body, "Reasons: query_3 1")
  const silent = digestDraft("abandon_digest", row([{ error_class: null, error_code: null, provider: "google_play", count: 3, countries: ["NG"] }], 3), NOW)
  assertStringIncludes(silent.body, "3 × The buyer started checkout and didn't finish (buyer backed out) — Nigeria")
  assertEquals(explainReasons(null), [])
})
