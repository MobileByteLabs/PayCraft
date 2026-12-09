// supabase/functions/_shared/device-caller.ts
//
// Edge side of migration 239's per-app identity switch (identity_enforcement: off | warn | enforce).
// One service-role call to `_identity_gate(p_tenant, p_token, p_surface)` decides allow / refuse AND writes warn's
// deduped `identity.would_refuse` audit row — this file never re-implements the rule (GOAL D5/D7/D8).
//   off / unknown token / verified device → allowed
//   warn  + unverified device             → allowed (the gate records the would-refuse row)
//   enforce + unverified device           → refused: 403 identity_not_verified
// A failed gate call is refused (503 identity_check_failed), never silently allowed.
// Used by winback, ad-reward, attribution-ids, events and checkout-initiate. Device change/cancel keep 235's hard
// gate in _shared/mutation-caller.ts regardless of the switch (D9).

// deno-lint-ignore no-explicit-any
type Db = { from: (t: string) => any; rpc: (fn: string, args: Record<string, unknown>) => PromiseLike<{ data: any; error: any }> };
export type Mode = "off" | "warn" | "enforce";
export type DeviceCaller = { email: string | null; subjectId: string | null; verified: boolean; allowed: boolean; failed: boolean };
export type Refusal = { error: string; status: number };

export async function deviceCaller(db: Db, tenantId: string, token: string | null, surface: string): Promise<DeviceCaller> {
  // No token = no device: the gate would answer true (unknown token), so skip the round trip.
  if (!token) return { email: null, subjectId: null, verified: false, allowed: true, failed: false };
  const { data: d } = await db.from("registered_devices").select("email,subject_id,identity_verified")
    .eq("device_token", token).eq("tenant_id", tenantId).maybeSingle();
  const base = { email: d?.email ?? null, subjectId: d?.subject_id ?? null, verified: d?.identity_verified === true };
  // Unknown token or verified device: the gate would answer true and log nothing, so skip the round trip — this keeps
  // the hot path (events) at one query per request, as before 239 (audit F-2-02). Only an UNVERIFIED device asks the
  // gate, which decides by the app's mode and writes warn's row.
  if (!d || base.verified) return { ...base, allowed: true, failed: false };
  const { data: ok, error } = await db.rpc("_identity_gate", { p_tenant: tenantId, p_token: token, p_surface: surface });
  if (error) console.error(`device-caller: _identity_gate failed (${surface}): ${error.message}`);
  return { ...base, allowed: !error && ok === true, failed: !!error };
}

/** 239's _identity_mode; a missing tenant (NULL) is off. Only checkout-initiate needs the mode itself. */
export async function identityMode(db: Db, tenantId: string): Promise<Mode> {
  const { data } = await db.rpc("_identity_mode", { p_tenant: tenantId });
  return data === "enforce" || data === "warn" ? data : "off";
}

export const identityRefusal = (c: DeviceCaller): Refusal | null =>
  c.failed ? { error: "identity_check_failed", status: 503 } : c.allowed ? null : { error: "identity_not_verified", status: 403 };

/** The device's email when it may stand for the buyer (always under off/warn; only verified under enforce). */
export const trustedEmail = (c: DeviceCaller): string | null => (c.allowed ? c.email : null);

/** checkout-initiate: under enforce an offer needs the device's VERIFIED email to be the checkout email. */
export const offerAllowed = (c: DeviceCaller, mode: Mode, customerEmail: string): boolean =>
  c.allowed && (mode !== "enforce" || (c.verified && !!c.email && c.email.toLowerCase() === customerEmail.trim().toLowerCase()));
