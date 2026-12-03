// Run: deno test -A supabase/functions/__tests__/rconfig.test.ts
//
// _shared/rconfig.ts: the knobs the server tunes from the rconfig dashboard. Without RCONFIG_TOKEN /
// RCONFIG_APP_ID (every test run, and a deployment that has not set them) `knob()` is the shipped
// default and `ready()` resolves without touching the network; a pinned test snapshot wins over the
// default; the two shared modules that take knob-driven defaults read them at call time.
import { assert, assertEquals } from "https://deno.land/std@0.224.0/assert/mod.ts"
import { __setKnobsForTest, DEFAULTS, knob, knobsSource, ready } from "../_shared/rconfig.ts"

Deno.test("RC-01 unconfigured: knob() is the shipped default and ready() resolves offline", async () => {
  Deno.env.delete("RCONFIG_TOKEN")
  Deno.env.delete("RCONFIG_APP_ID")
  await ready()
  assertEquals(knob("alerts_spike_min_failures"), 5)
  assertEquals(knob("stitch_paid_cutoff_min"), DEFAULTS.stitch_paid_cutoff_min)
  assertEquals(knob("pricing_stage_b_enabled"), false)
  assertEquals(knob("insights_prices_usd_per_mtok")["claude-opus-5-5"].output, 20)
  assertEquals(knobsSource().source, "defaults")
})

Deno.test("RC-02 a pinned test snapshot overrides the default, and clears", () => {
  __setKnobsForTest({ alerts_spike_min_failures: 9, pricing_stage_b_enabled: true })
  try {
    assertEquals(knob("alerts_spike_min_failures"), 9)
    assertEquals(knob("pricing_stage_b_enabled"), true)
    assertEquals(knob("alerts_spike_multiplier"), 3) // not pinned → default
  } finally {
    __setKnobsForTest(null)
  }
  assertEquals(knob("alerts_spike_min_failures"), 5)
})

Deno.test("RC-03 every default has the type its readers expect (rconfig types: number | boolean | json)", () => {
  for (const [k, v] of Object.entries(DEFAULTS)) {
    const t = typeof v
    assert(t === "number" || t === "boolean" || t === "object", `${k} is ${t}`)
    if (t === "number") assert(Number.isFinite(v as number) && (v as number) >= 0, `${k} = ${v}`)
  }
})

Deno.test("RC-04 a knob-driven default parameter is read at call time, not at module load", async () => {
  const { retryDueDeliveries } = await import("../_shared/alert-channels.ts")
  const seen: number[] = []
  const db = { rpc: (_fn: string, args: { p_limit: number }) => { seen.push(args.p_limit); return Promise.resolve({ data: [], error: null }) } }
  __setKnobsForTest({ alert_retry_batch: 7 })
  try {
    // deno-lint-ignore no-explicit-any
    await retryDueDeliveries(db as any, {})
  } finally {
    __setKnobsForTest(null)
  }
  assertEquals(seen, [7])
})
