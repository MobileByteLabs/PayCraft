import { describe, expect, it } from "@jest/globals"
import {
  ENFORCEMENT_MESSAGES,
  MODES,
  confirmProblem,
  refusesSoon,
  validateEnforcement,
  type EnforcementDraft,
} from "@/lib/identity-enforcement"

// Mirrors 239's tenant_identity_enforcement_save codes (supabase/tests/239_identity_enforcement_test.sql asserts the
// database side). `bad_enforce_after` is the only dashboard-side code.
const PAST = new Date(Date.now() - 86_400_000).toISOString()
const FUTURE = new Date(Date.now() + 30 * 86_400_000).toISOString()
const d = (mode: string, enforce_after: string | null = null) => ({ mode, enforce_after }) as EnforcementDraft

describe("validateEnforcement", () => {
  it("accepts every mode without a date", () => {
    for (const m of MODES) expect(validateEnforcement(d(m))).toBeNull()
  })
  it("refuses an unknown mode", () => {
    expect(validateEnforcement(d("bad"))).toBe("unknown_mode")
  })
  it("refuses a date outside warn", () => {
    expect(validateEnforcement(d("off", FUTURE))).toBe("enforce_after_requires_warn")
    expect(validateEnforcement(d("enforce", FUTURE))).toBe("enforce_after_requires_warn")
  })
  it("refuses a string that is not a date", () => {
    expect(validateEnforcement(d("warn", "tomorrow"))).toBe("bad_enforce_after")
  })
  it("accepts a past date with warn (enforce now) and a future one", () => {
    expect(validateEnforcement(d("warn", PAST))).toBeNull()
    expect(refusesSoon(d("warn", PAST))).toBe(true)
    expect(validateEnforcement(d("warn", FUTURE))).toBeNull()
  })
})

describe("refusesSoon", () => {
  it("is true for enforce and warn with a date only", () => {
    expect(refusesSoon(d("enforce"))).toBe(true)
    expect(refusesSoon(d("warn", FUTURE))).toBe(true)
    expect(refusesSoon(d("warn"))).toBe(false)
    expect(refusesSoon(d("off"))).toBe(false)
  })
})

describe("confirmProblem", () => {
  it("needs nothing for warn without a date, a zero count, or a matching confirm", () => {
    expect(confirmProblem(d("warn"), 4, undefined)).toBeNull()
    expect(confirmProblem(d("enforce"), 0, undefined)).toBeNull()
    expect(confirmProblem(d("enforce"), 4, 4)).toBeNull()
    expect(confirmProblem(d("off"), 4, undefined)).toBeNull()
  })
  it("refuses a missing or stale confirm", () => {
    expect(confirmProblem(d("enforce"), 4, undefined)).toBe("confirm_would_refuse")
    expect(confirmProblem(d("enforce"), 4, 3)).toBe("confirm_would_refuse")
    expect(confirmProblem(d("enforce"), 4, "4")).toBe("confirm_would_refuse")
    expect(confirmProblem(d("warn", PAST), 4, undefined)).toBe("confirm_would_refuse")
  })
})

describe("ENFORCEMENT_MESSAGES", () => {
  it("has a message for every code either check can return, plus the RPC's", () => {
    for (const code of ["unknown_mode", "enforce_after_requires_warn", "bad_enforce_after", "confirm_would_refuse", "unknown_tenant", "forbidden"]) {
      expect(ENFORCEMENT_MESSAGES[code]).toEqual(expect.any(String))
    }
  })
})
