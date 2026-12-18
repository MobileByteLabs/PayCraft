// Run: deno test -A supabase/functions/__tests__/subscription-period.test.ts
//
// B1: an active subscription row must carry a non-null current_period_end, or every premium gate
// (`current_period_end > now()`) reads it as not-premium and locks out a paying buyer. The one-time
// lanes (BTCPay, Midtrans order settlement) have no renewal date, so they stamp lifetimePeriodEnd()
// instead of null — a one-time purchase is perpetual access, matching stripe-webhook's lifetime price.
import { assert, assertEquals } from "https://deno.land/std@0.224.0/assert/mod.ts"
import { lifetimePeriodEnd, LIFETIME_PERIOD_MS } from "../_shared/subscription-period.ts"

const NOW = new Date("2026-12-19T00:00:00Z")

Deno.test("lifetimePeriodEnd is the lifetime horizon from the given instant", () => {
  assertEquals(lifetimePeriodEnd(NOW).getTime(), NOW.getTime() + LIFETIME_PERIOD_MS)
})

Deno.test("lifetimePeriodEnd is far enough future to pass `current_period_end > now()`", () => {
  assert(lifetimePeriodEnd(NOW).getTime() > NOW.getTime())
  // ~100 years, so a one-time buyer stays premium for any realistic horizon
  const years = (lifetimePeriodEnd(NOW).getTime() - NOW.getTime()) / (365 * 24 * 60 * 60 * 1000)
  assert(years >= 99 && years <= 101, `expected ~100 years, got ${years}`)
})

Deno.test("defaults to real-now when no instant is given (non-null, in the future)", () => {
  const end = lifetimePeriodEnd()
  assert(end.getTime() > Date.now())
})
