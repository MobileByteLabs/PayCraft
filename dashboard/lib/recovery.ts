// dashboard/lib/recovery.ts
//
// Web abandon recovery — the dashboard mirror (paycraft-web-abandon-recovery, T9). validateRecoveryConfig mirrors
// the tenant_recovery_config_save rules (migration 246) so the Settings form shows the same errors before the
// round-trip; recoveryFunnel turns attempt_recoveries rows into the Analytics funnel. Both pure (jest-tested).

export interface RecoveryConfigInput {
  enabled: boolean
  couponId: string | null
  fromName: string | null
  fromEmail: string | null
  senderVerified: boolean
  checkoutUrl: string | null
}

/** Mirrors the save RPC's error codes. Returns the first problem, or null when the input is savable. */
export function validateRecoveryConfig(i: RecoveryConfigInput): string | null {
  if (i.enabled && !i.couponId) return "recovery_coupon_required"
  if (i.enabled && (!i.checkoutUrl || !/^https:\/\//.test(i.checkoutUrl))) return "recovery_checkout_url_invalid"
  if (i.senderVerified && (!i.fromEmail || !i.fromEmail.includes("@"))) return "recovery_sender_invalid"
  return null
}

export const RECOVERY_ERROR_TEXT: Record<string, string> = {
  recovery_coupon_required: "Pick a recovery coupon before turning recovery on.",
  recovery_checkout_url_invalid: "Enter your checkout page URL (https://…) before turning recovery on.",
  recovery_sender_invalid: "A verified sender needs a valid from-address.",
  recovery_coupon_unknown: "That coupon doesn't belong to this app.",
}

export type RecoveryState = "eligible" | "messaged" | "clicked" | "recovered" | "expired" | "suppressed"

export interface RecoveryRow {
  state: RecoveryState
  revenue_cents: number | null
}

export interface RecoveryFunnel {
  messaged: number // reached the buyer (messaged → clicked → recovered all count as "an email went out")
  clicked: number // clicked the CTA (clicked → recovered)
  recovered: number
  suppressed: number
  revenueCents: number
  recoveredRate: number // recovered / messaged, 0 when none messaged
}

/** Count the recovery ledger into the funnel. messaged is the denominator — a recovered row was messaged first. */
export function recoveryFunnel(rows: RecoveryRow[]): RecoveryFunnel {
  let messaged = 0, clicked = 0, recovered = 0, suppressed = 0, revenueCents = 0
  for (const r of rows) {
    if (r.state === "suppressed") suppressed++
    if (r.state === "messaged" || r.state === "clicked" || r.state === "recovered") messaged++
    if (r.state === "clicked" || r.state === "recovered") clicked++
    if (r.state === "recovered") {
      recovered++
      revenueCents += r.revenue_cents ?? 0
    }
  }
  return { messaged, clicked, recovered, suppressed, revenueCents, recoveredRate: messaged ? recovered / messaged : 0 }
}
