// Tests for _shared/one-time-grant.ts — native-store one-time purchases → CanonicalEvent, with the
// timed-pass window (mirroring SQL paycraft_timed_period_end) and refund/pending handling.
import { assertEquals } from "https://deno.land/std@0.208.0/assert/assert_equals.ts";
import {
  appleOneTimeToCanonical,
  oneTimeKind,
  playProductToCanonical,
  timedExpiry,
} from "../_shared/one-time-grant.ts";

const NOW = new Date("2026-12-24T00:00:00.000Z");
const h = (n: number) => new Date(NOW.getTime() + n * 3_600_000).toISOString();

Deno.test("timedExpiry: null hours → permanent (null)", () => {
  assertEquals(timedExpiry(null, NOW, null), null);
  assertEquals(timedExpiry(undefined, NOW, null), null);
});

Deno.test("timedExpiry: fresh pass → now + hours", () => {
  assertEquals(timedExpiry(24, NOW, null), h(24));
});

Deno.test("timedExpiry: a future window STACKS (extend, not reset)", () => {
  assertEquals(timedExpiry(24, NOW, new Date(NOW.getTime() + 10 * 3_600_000)), h(34));
});

Deno.test("timedExpiry: a lapsed window does NOT stack — runs from now", () => {
  assertEquals(timedExpiry(24, NOW, new Date(NOW.getTime() - 5 * 3_600_000)), h(24));
});

Deno.test("play: purchased timed pass → active with a 24h window", () => {
  const ev = playProductToCanonical(
    { purchaseState: 0, purchaseTimeMillis: String(NOW.getTime()) },
    "coins_daypass",
    "tok-1",
    { appUserId: "u1", accessDurationHours: 24, existingExpiry: null, now: NOW },
  );
  assertEquals(ev.canonicalState, "active");
  assertEquals(ev.expiresAt, h(24));
  assertEquals(ev.willRenew, false);
  assertEquals(ev.provider, "google_play");
  assertEquals(ev.stableTxnId, "tok-1");
});

Deno.test("play: purchased permanent (no duration) → active, never expires", () => {
  const ev = playProductToCanonical(
    { purchaseState: 0 },
    "lifetime_unlock",
    "tok-2",
    { appUserId: "u1", accessDurationHours: null, existingExpiry: null, now: NOW },
  );
  assertEquals(ev.canonicalState, "active");
  assertEquals(ev.expiresAt, null);
});

Deno.test("play: canceled/refunded → refunded, no window carried", () => {
  const ev = playProductToCanonical(
    { purchaseState: 1 },
    "coins_daypass",
    "tok-3",
    { appUserId: "u1", accessDurationHours: 24, existingExpiry: null, now: NOW },
  );
  assertEquals(ev.canonicalState, "refunded");
  assertEquals(ev.expiresAt, null); // a refund must never grant a window
});

Deno.test("play: pending → pending, no window; sandbox detected", () => {
  const ev = playProductToCanonical(
    { purchaseState: 2, purchaseType: 0 },
    "coins_daypass",
    "tok-4",
    { appUserId: "u1", accessDurationHours: 24, existingExpiry: null, now: NOW },
  );
  assertEquals(ev.canonicalState, "pending");
  assertEquals(ev.expiresAt, null);
  assertEquals(ev.isSandbox, true);
});

Deno.test("play: a second timed pass stacks onto the buyer's live window", () => {
  const ev = playProductToCanonical(
    { purchaseState: 0 },
    "coins_daypass",
    "tok-5",
    { appUserId: "u1", accessDurationHours: 24, existingExpiry: new Date(NOW.getTime() + 20 * 3_600_000), now: NOW },
  );
  assertEquals(ev.expiresAt, h(44)); // 20h left + 24h
});

Deno.test("apple: completed consumable → active with window; appAccountToken owns it", () => {
  const ev = appleOneTimeToCanonical(
    { productId: "day_pass", type: "Consumable", purchaseDate: NOW.getTime(), appAccountToken: "owner-abc", transactionId: "txn-1", environment: "Production" },
    { appUserId: "fallback", accessDurationHours: 24, existingExpiry: null, now: NOW },
  );
  assertEquals(ev.canonicalState, "active");
  assertEquals(ev.expiresAt, h(24));
  assertEquals(ev.appUserId, "owner-abc");
  assertEquals(ev.provider, "app_store");
  assertEquals(ev.stableTxnId, "txn-1");
});

Deno.test("apple: revoked/refunded → refunded, no window; sandbox detected", () => {
  const ev = appleOneTimeToCanonical(
    { productId: "day_pass", purchaseDate: NOW.getTime(), revocationDate: NOW.getTime(), transactionId: "txn-2", environment: "Sandbox" },
    { appUserId: "u1", accessDurationHours: 24, existingExpiry: null, now: NOW },
  );
  assertEquals(ev.canonicalState, "refunded");
  assertEquals(ev.expiresAt, null);
  assertEquals(ev.isSandbox, true);
});

Deno.test("oneTimeKind: a coin pack (grant_quantity > 0) is units", () => {
  assertEquals(oneTimeKind({ accessDurationHours: null, grantQuantity: 100 }), "units");
});

Deno.test("oneTimeKind: a timed pass (hours, no units) is access", () => {
  assertEquals(oneTimeKind({ accessDurationHours: 24, grantQuantity: 0 }), "access");
});

Deno.test("oneTimeKind: a permanent unlock (no hours, no units) is access", () => {
  assertEquals(oneTimeKind({ accessDurationHours: null, grantQuantity: 0 }), "access");
});

Deno.test("oneTimeKind: an unknown product (null facts) defaults to access", () => {
  assertEquals(oneTimeKind(null), "access");
});
