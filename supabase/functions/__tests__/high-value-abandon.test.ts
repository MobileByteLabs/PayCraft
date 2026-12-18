// T7: the high_value_abandon owner-alert draft (migration 246). Pure draft — one row in, one alert out.
import { assertEquals, assertStringIncludes } from "https://deno.land/std@0.224.0/assert/mod.ts"
import { highValueAbandonDraft } from "../attempt-alerts/engine.ts"

const NOW = new Date("2026-12-16T10:00:00Z")

const row = (o: Record<string, unknown> = {}) => ({
  attempt_ref: "att-1",
  tenant_id: "t-1",
  mode: "live",
  plan: "pro-annual",
  provider: "stripe",
  outcome: "abandoned",
  error_class: null,
  error_code: null,
  base_price_cents: 4999,
  base_currency: "USD",
  ...o,
})

Deno.test("high_value_abandon: price leads the title, keyed by the attempt, critical", () => {
  const d = highValueAbandonDraft(row(), NOW)
  assertEquals(d.kind, "high_value_abandon")
  assertEquals(d.severity, "critical")
  assertEquals(d.dedupeKey, "att-1")
  assertStringIncludes(d.title, "49.99 USD")
  assertStringIncludes(d.title, "pro-annual via stripe")
  assertStringIncludes(d.body, "left checkout without paying") // abandoned → buyer-left phrasing
})

Deno.test("high_value_abandon: a payment_failed explains the cause via failure-reason", () => {
  const d = highValueAbandonDraft(row({ outcome: "payment_failed", error_class: "card", error_code: "card_declined" }), NOW)
  // failure-reason turns the code into a human cause, not a raw code.
  assertEquals(d.body.includes("card_declined"), false)
  assertStringIncludes(d.title, "49.99 USD")
})

Deno.test("high_value_abandon: test mode is flagged in the title", () => {
  const d = highValueAbandonDraft(row({ mode: "test" }), NOW)
  assertStringIncludes(d.title, "(test mode)")
})
