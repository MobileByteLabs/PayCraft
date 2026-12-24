// Run: deno test -A supabase/functions/__tests__/subscription-period.test.ts
//
// B1: an active subscription row must carry a non-null current_period_end, or every premium gate
// (`current_period_end > now()`) reads it as not-premium and locks out a paying buyer. The one-time
// lanes (BTCPay, Midtrans order settlement) have no renewal date, so they stamp lifetimePeriodEnd()
// instead of null — a one-time purchase is perpetual access, matching stripe-webhook's lifetime price.
import { assert, assertEquals } from "https://deno.land/std@0.224.0/assert/mod.ts"
import { lifetimePeriodEnd, LIFETIME_PERIOD_MS, timedPassPeriodEnd } from "../_shared/subscription-period.ts"

const NOW = new Date("2026-12-19T00:00:00Z")
const HOUR = 60 * 60 * 1000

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

// Timed access pass (247): a day pass grants premium for exactly its window, and a second pass bought
// before the first lapses EXTENDS rather than resets. These pin that, and the lapse (far from lifetime).
Deno.test("timedPassPeriodEnd: a 24h pass with no prior access ends 24h from now", () => {
  assertEquals(timedPassPeriodEnd(24, NOW, null).getTime(), NOW.getTime() + 24 * HOUR)
})

Deno.test("timedPassPeriodEnd stacks: buying a 24h pass over 10h remaining extends to 34h", () => {
  const prior = new Date(NOW.getTime() + 10 * HOUR)
  assertEquals(timedPassPeriodEnd(24, NOW, prior).getTime(), prior.getTime() + 24 * HOUR)
})

Deno.test("timedPassPeriodEnd does NOT stack onto an already-lapsed pass (prior in the past)", () => {
  const lapsed = new Date(NOW.getTime() - 5 * HOUR)
  assertEquals(timedPassPeriodEnd(24, NOW, lapsed).getTime(), NOW.getTime() + 24 * HOUR)
})

Deno.test("timedPassPeriodEnd is a real expiry, not a lifetime grant", () => {
  const end = timedPassPeriodEnd(48, NOW, null)
  assert(end.getTime() < NOW.getTime() + LIFETIME_PERIOD_MS, "a pass must lapse, unlike a lifetime grant")
  assert(end.getTime() > NOW.getTime())
})
