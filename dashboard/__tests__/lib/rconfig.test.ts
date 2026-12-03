/**
 * lib/rconfig.ts — the dashboard's rconfig knobs. Unconfigured (no RCONFIG_TOKEN / RCONFIG_APP_ID, which is every
 * test run and a deployment that never set them) every knob is the shipped default and ready() resolves without the
 * SDK or the network; a pinned snapshot wins; the readers that moved onto knobs follow a pinned value.
 */
import { __setKnobsForTest, DEFAULTS, knob, knobsSource, ready } from "@/lib/rconfig"
import { checkEdgeRateLimit } from "@/lib/edge-rate-limit"

describe("lib/rconfig", () => {
  beforeEach(() => {
    delete process.env.RCONFIG_TOKEN
    delete process.env.RCONFIG_APP_ID
    __setKnobsForTest(null)
  })

  it("RC-D1 unconfigured: defaults, offline", async () => {
    await ready()
    expect(knob("ai_chat_max_steps")).toBe(8)
    expect(knob("ai_chat_max_step_cost_usd")).toBe(0.3)
    expect(knob("dash_ratelimit_max_requests")).toBe(DEFAULTS.dash_ratelimit_max_requests)
    expect(knobsSource()).toEqual({ source: "defaults", version: null, age_s: null })
  })

  it("RC-D2 a pinned snapshot overrides, unpinned keys stay default, clearing restores", () => {
    __setKnobsForTest({ ai_chat_max_steps: 2 })
    expect(knob("ai_chat_max_steps")).toBe(2)
    expect(knob("ai_chat_tool_calls_per_step")).toBe(6)
    __setKnobsForTest(null)
    expect(knob("ai_chat_max_steps")).toBe(8)
  })

  it("RC-D3 every default is a finite non-negative number (rconfig `number` parameters)", () => {
    for (const [k, v] of Object.entries(DEFAULTS)) {
      expect(typeof v).toBe("number")
      expect(Number.isFinite(v) && v >= 0).toBe(true)
      expect(k).toMatch(/^[a-z][a-z0-9_]*$/) // rconfig's parameter_key_shape
    }
  })

  it("RC-D4 the middleware limiter reads its ceiling at call time", () => {
    __setKnobsForTest({ dash_ratelimit_max_requests: 2, dash_ratelimit_window_ms: 60_000 })
    const ip = `203.0.113.${Math.floor(Math.random() * 250)}`
    expect(checkEdgeRateLimit(ip).ok).toBe(true)
    expect(checkEdgeRateLimit(ip).ok).toBe(true)
    expect(checkEdgeRateLimit(ip).ok).toBe(false)
  })
})
