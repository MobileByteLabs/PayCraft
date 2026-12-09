// The identity-enforcement setting (paycraft-device-identity-hardening GOAL D2, AC-10).
// The database owns the rule — 239's tenant_identity_enforcement_save — and this mirrors it with the SAME codes
// (supabase/tests/239_identity_enforcement_test.sql asserts the database side). `bad_enforce_after` is the only
// dashboard-side code: a string that is not a date never reaches the database. A PAST enforce_after is valid:
// 239 reads it as "enforce now" (_identity_mode), so it is confirmed like Enforce, never refused.
export const MODES = ["off", "warn", "enforce"] as const
export type Mode = (typeof MODES)[number]
export type EnforcementDraft = { mode: Mode; enforce_after: string | null }
/** 242's tenant_identity_enforcement_status. `surface` is the gate's surface name (after_jsonb->>'surface'). */
export type SecurityStatus = {
  mode: Mode
  effective_mode: Mode
  enforce_after: string | null
  can_edit: boolean
  would_refuse_7d: number
  would_refuse: { surface: string; d7: number; d30: number }[]
  installs: { sdk_version: string | null; verified: number; unverified: number }[]
}

export function validateEnforcement(d: EnforcementDraft): string | null {
  if (!(MODES as readonly string[]).includes(d.mode)) return "unknown_mode"
  if (d.enforce_after == null) return null
  if (d.mode !== "warn") return "enforce_after_requires_warn"
  return Number.isFinite(Date.parse(d.enforce_after)) ? null : "bad_enforce_after"
}

/** True when this setting refuses unverified devices now or on a date (a past date = now, per _identity_mode). */
export const refusesSoon = (d: EnforcementDraft) => d.mode === "enforce" || (d.mode === "warn" && d.enforce_after != null)

/** Enforcing over real would-refuse traffic must echo the count the caller saw (the /v1/sync confirm_count gate). */
export function confirmProblem(d: EnforcementDraft, wouldRefuse7d: number, confirm: unknown): string | null {
  return refusesSoon(d) && wouldRefuse7d > 0 && confirm !== wouldRefuse7d ? "confirm_would_refuse" : null
}

/** A request body → draft. A blank enforce_after means none. */
export function draftFrom(body: Record<string, unknown> | null): EnforcementDraft {
  return {
    mode: body?.mode as Mode,
    enforce_after: body?.enforce_after ? String(body.enforce_after) : null,
  }
}

/** The 239 save RPC's 22023 codes, picked out of a PostgREST error message. */
export const saveErrorCode = (message: string | undefined) =>
  /unknown_mode|enforce_after_requires_warn|unknown_tenant/.exec(message ?? "")?.[0] ?? null

export const MODE_COPY: Record<Mode, { label: string; consequence: string }> = {
  off: { label: "Off", consequence: "Any device that registers with an email is treated as that person. Nothing is recorded." },
  warn: { label: "Warn", consequence: "Same answers as Off, and each time an unverified device would have been refused it is counted below." },
  enforce: { label: "Enforce", consequence: "Devices your app has not verified get no premium, no device list, no billing links and no offers. Paying users on older app versions can lose access." },
}

export const ENFORCEMENT_MESSAGES: Record<string, string> = {
  unknown_mode: "Choose Off, Warn or Enforce.",
  enforce_after_requires_warn: "A start date only applies while the mode is Warn.",
  unknown_tenant: "This app no longer exists. Reload the page.",
  bad_enforce_after: "That is not a date.",
  confirm_would_refuse: "The would-refuse count changed. Review it and confirm again.",
  forbidden: "Only an owner or admin of this app can change this.",
}
