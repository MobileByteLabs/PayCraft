// Edge side of migration 239's _identity_gate (paycraft-device-identity-hardening 02). The db is faked; its gate
// follows 01's rule: off / unknown token / verified → true; enforce + unverified → false; warn → true (+ audit row).
// Run: CONFIG_SKIP_SERVE=1 deno test -A supabase/functions/__tests__/device-caller.test.ts
import { assertEquals } from "https://deno.land/std@0.224.0/assert/mod.ts";
import { deviceCaller, identityMode, identityRefusal, offerAllowed, trustedEmail } from "../_shared/device-caller.ts";

const T = "b3236e48-f677-43cf-9f89-b91de3a86ac8";
type Mode = "off" | "warn" | "enforce";

function fakeDb(mode: Mode | null, device: Record<string, unknown> | null, gateError = false) {
  const calls: Record<string, unknown>[] = [];
  const chain = { select: () => chain, eq: () => chain, maybeSingle: async () => ({ data: device, error: null }) };
  return {
    calls,
    from: () => chain,
    rpc: async (fn: string, args: Record<string, unknown>) => {
      calls.push({ fn, ...args });
      if (fn === "_identity_mode") return { data: mode, error: null };
      if (gateError) return { data: null, error: { message: "boom" } };
      return { data: mode !== "enforce" || !device || device.identity_verified === true, error: null };
    },
  };
}
const dev = (v: boolean) => ({ email: "a@x.io", subject_id: "s1", identity_verified: v });
const SURFACES = ["winback", "ad-reward", "attribution-ids", "events", "checkout-initiate"];

for (const s of SURFACES) {
  for (const mode of ["off", "warn", "enforce"] as const) {
    for (const v of [true, false]) {
      Deno.test(`${s} · ${mode} · verified=${v}`, async () => {
        const db = fakeDb(mode, dev(v));
        const c = await deviceCaller(db, T, "tok", s);
        const refuse = mode === "enforce" && !v;
        // the gate is asked only about an UNVERIFIED device (a verified one passes without the round trip — audit F-2-02)
        assertEquals(db.calls.filter((c) => c.fn === "_identity_gate"), v ? [] : [{ fn: "_identity_gate", p_tenant: T, p_token: "tok", p_surface: s }]);
        assertEquals(identityRefusal(c), refuse ? { error: "identity_not_verified", status: 403 } : null); // winback/ad-reward/attribution-ids
        assertEquals(trustedEmail(c), refuse ? null : "a@x.io"); // events / winback buyer
        assertEquals(offerAllowed(c, await identityMode(db, T), "A@x.io"), !refuse); // checkout-initiate
      });
    }
  }
}

Deno.test("enforce: verified email ≠ checkout email ⇒ no offer", async () => {
  const db = fakeDb("enforce", dev(true));
  assertEquals(offerAllowed(await deviceCaller(db, T, "tok", "checkout-initiate"), await identityMode(db, T), "b@x.io"), false);
});

Deno.test("no token ⇒ allowed, no gate call (today's anonymous path)", async () => {
  const db = fakeDb("enforce", null);
  const c = await deviceCaller(db, T, null, "winback");
  assertEquals([c.allowed, c.email, db.calls.length], [true, null, 0]);
});

Deno.test("unknown token (no device row) ⇒ allowed, no gate call", async () => {
  const db = fakeDb("enforce", null);
  const c = await deviceCaller(db, T, "tok-unknown", "events");
  assertEquals([c.allowed, c.email, db.calls.filter((x) => x.fn === "_identity_gate").length], [true, null, 0]);
});

Deno.test("no tenant ⇒ mode off", async () => assertEquals(await identityMode(fakeDb(null, null), T), "off"));

Deno.test("gate error ⇒ refused 503, never silently allowed", async () => {
  const c = await deviceCaller(fakeDb("warn", dev(false), true), T, "tok", "events");
  assertEquals([identityRefusal(c), trustedEmail(c)], [{ error: "identity_check_failed", status: 503 }, null]);
});
