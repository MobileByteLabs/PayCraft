import { recoveryFunnel, type RecoveryRow, validateRecoveryConfig } from "@/lib/recovery"

describe("validateRecoveryConfig (mirror of tenant_recovery_config_save)", () => {
  const ok = { enabled: true, couponId: "c1", fromName: null, fromEmail: null, senderVerified: false, checkoutUrl: "https://site/checkout" }

  it("passes a complete enabled config", () => {
    expect(validateRecoveryConfig(ok)).toBeNull()
  })
  it("requires a coupon to enable", () => {
    expect(validateRecoveryConfig({ ...ok, couponId: null })).toBe("recovery_coupon_required")
  })
  it("requires an https checkout URL to enable", () => {
    expect(validateRecoveryConfig({ ...ok, checkoutUrl: "http://site/checkout" })).toBe("recovery_checkout_url_invalid")
    expect(validateRecoveryConfig({ ...ok, checkoutUrl: null })).toBe("recovery_checkout_url_invalid")
  })
  it("a verified sender needs a valid from-address", () => {
    expect(validateRecoveryConfig({ ...ok, senderVerified: true, fromEmail: "nope" })).toBe("recovery_sender_invalid")
    expect(validateRecoveryConfig({ ...ok, senderVerified: true, fromEmail: "a@b.co" })).toBeNull()
  })
  it("a disabled config is always savable", () => {
    expect(validateRecoveryConfig({ enabled: false, couponId: null, fromName: null, fromEmail: null, senderVerified: false, checkoutUrl: null })).toBeNull()
  })
})

describe("recoveryFunnel", () => {
  it("counts the ledger: messaged ⊇ clicked ⊇ recovered, sums revenue", () => {
    const rows: RecoveryRow[] = [
      { state: "messaged", revenue_cents: null },
      { state: "clicked", revenue_cents: null },
      { state: "recovered", revenue_cents: 999 },
      { state: "recovered", revenue_cents: 4999 },
      { state: "suppressed", revenue_cents: null },
    ]
    const f = recoveryFunnel(rows)
    expect(f.messaged).toBe(4) // 1 messaged + 1 clicked + 2 recovered
    expect(f.clicked).toBe(3) // 1 clicked + 2 recovered
    expect(f.recovered).toBe(2)
    expect(f.suppressed).toBe(1)
    expect(f.revenueCents).toBe(5998)
    expect(f.recoveredRate).toBeCloseTo(0.5)
  })
  it("no messaged → zero rate, no divide-by-zero", () => {
    expect(recoveryFunnel([{ state: "suppressed", revenue_cents: null }]).recoveredRate).toBe(0)
  })
})
