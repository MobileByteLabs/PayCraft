// supabase/functions/_shared/one-time-grant.ts
//
// Native-store ONE-TIME purchases → CanonicalEvent (the day-pass / coin-pack / store-lifetime lane).
//
// Subscriptions carry their own store-side expiry (appleToCanonical / googleToCanonical in
// entitlement-reconcile.ts). A one-time purchase does NOT: a Play managed product (purchases.products)
// and an Apple consumable/non-consumable transaction have no renewal and no expiry. So the window is
// decided HERE, from the PayCraft product:
//   • access_duration_hours set → a TIMED pass. expires_at = timedExpiry(hours) and migration 203's
//     premium gate (expires_at > now()) lapses it on its own — no future store event is needed, which
//     is exactly why a one-time pass can be time-boxed at all.
//   • access_duration_hours null → PERMANENT (store lifetime). expires_at = null → never lapses.
//
// timedExpiry mirrors the SQL paycraft_timed_period_end (migration 247) byte-for-byte: GREATEST(now,
// existing) + hours, so buying a second pass before the first lapses EXTENDS rather than resets — the
// same rule the web-PSP chokepoint and the UPI lane already use. The caller passes the buyer's current
// latest expiry (max over their entitled records for this product); the mapper stays pure.

import { type CanonicalEvent, type CanonicalState, reconcileEntitlement } from "./entitlement-reconcile.ts";

// deno-lint-ignore no-explicit-any
type Admin = any;

/** The period_end a timed one-time pass grants, mirroring SQL paycraft_timed_period_end.
 *  null hours → null (a permanent one-time purchase never expires). */
export function timedExpiry(
  hours: number | null | undefined,
  now: Date,
  existingExpiry: Date | null,
): string | null {
  if (hours == null) return null;
  const from = existingExpiry && existingExpiry.getTime() > now.getTime() ? existingExpiry : now;
  return new Date(from.getTime() + hours * 3_600_000).toISOString();
}

/** Decoded Play purchases.products.get fields this mapper needs (the authoritative re-fetch, never the client body). */
export interface PlayProductTruth {
  purchaseState?: number; // 0 Purchased · 1 Canceled · 2 Pending
  purchaseTimeMillis?: string | number;
  obfuscatedExternalAccountId?: string;
  regionCode?: string;
  purchaseType?: number; // 0 Test (sandbox); absent on a real purchase
}

/** Decoded Apple "Get Transaction Info" signedTransactionInfo payload fields this mapper needs. */
export interface AppleTransactionTruth {
  productId?: string;
  type?: string; // "Consumable" | "Non-Consumable" | …
  purchaseDate?: number | string;
  revocationDate?: number | string | null;
  appAccountToken?: string;
  environment?: string;
  storefront?: string;
  transactionId?: string;
}

export interface OneTimeInputs {
  appUserId: string;
  /** The PayCraft product's timed window; null = permanent. */
  accessDurationHours: number | null;
  /** The buyer's current latest expiry for this product (for stacking); null if none / permanent. */
  existingExpiry: Date | null;
  /** The country the store reports (alpha-2 already resolved by the caller), or null. */
  country?: string | null;
  now?: Date;
}

/**
 * Google Play one-time (managed) product → CanonicalEvent.
 * purchaseState 0 Purchased → active (entitled, with the product's window); 1 Canceled/refunded → refunded;
 * 2 Pending → pending. Sandbox = purchaseType === 0.
 */
export function playProductToCanonical(
  truth: PlayProductTruth,
  productId: string,
  purchaseToken: string,
  i: OneTimeInputs,
): CanonicalEvent {
  const now = i.now ?? new Date();
  let canonicalState: CanonicalState;
  switch (truth.purchaseState) {
    case 0: canonicalState = "active"; break;
    case 1: canonicalState = "refunded"; break;
    default: canonicalState = "pending"; // 2 or unknown
  }
  const entitled = canonicalState === "active";
  const purchaseMs = truth.purchaseTimeMillis != null ? Number(truth.purchaseTimeMillis) : NaN;
  return {
    appUserId: i.appUserId,
    tenantId: null,
    provider: "google_play",
    productId,
    stableTxnId: purchaseToken,
    canonicalState,
    // A refund/pending must not carry a window — only a live grant gets one.
    expiresAt: entitled ? timedExpiry(i.accessDurationHours, now, i.existingExpiry) : null,
    willRenew: false,
    inGraceUntil: null,
    isSandbox: truth.purchaseType === 0,
    latestEventTs: Number.isFinite(purchaseMs) ? new Date(purchaseMs).toISOString() : now.toISOString(),
    rawStoreState: { purchaseState: truth.purchaseState, productId, kind: "one_time" },
    country: i.country ?? null,
  };
}

/**
 * Apple consumable / non-consumable transaction → CanonicalEvent.
 * A revocationDate means Apple refunded/revoked it → refunded; otherwise a completed purchase → active.
 * Apple one-time transactions carry no expiry, so the window is the product's (timed) or permanent.
 */
export function appleOneTimeToCanonical(
  txInfo: AppleTransactionTruth,
  i: OneTimeInputs,
): CanonicalEvent {
  const now = i.now ?? new Date();
  const revoked = txInfo.revocationDate != null && txInfo.revocationDate !== "";
  const canonicalState: CanonicalState = revoked ? "refunded" : "active";
  const entitled = canonicalState === "active";
  const purchaseMs = txInfo.purchaseDate != null ? Number(txInfo.purchaseDate) : NaN;
  return {
    appUserId: txInfo.appAccountToken ?? i.appUserId,
    tenantId: null,
    provider: "app_store",
    productId: txInfo.productId ?? "unknown",
    stableTxnId: txInfo.transactionId ?? "unknown",
    canonicalState,
    expiresAt: entitled ? timedExpiry(i.accessDurationHours, now, i.existingExpiry) : null,
    willRenew: false,
    inGraceUntil: null,
    isSandbox: txInfo.environment === "Sandbox",
    latestEventTs: Number.isFinite(purchaseMs) ? new Date(purchaseMs).toISOString() : now.toISOString(),
    rawStoreState: { type: txInfo.type, productId: txInfo.productId, kind: "one_time" },
    country: i.country ?? null,
  };
}

// ── store-side lookups both native lanes share ──────────────────────────────────────────────────────

/** A PayCraft one-time product's two monetization facts, read from the catalogue by its store id. */
export interface OneTimeFacts {
  /** Timed access window in hours (a day pass); null = permanent premium (store lifetime). */
  accessDurationHours: number | null;
  /** Units this pack credits to a balance (a coin pack); 0 = not a units product. */
  grantQuantity: number;
}

/**
 * Resolve a store purchase's PayCraft product facts by its store product id. Returns null when the id
 * is not in the tenant's catalogue. `col` is play_product_id or app_store_product_id.
 */
export async function oneTimeProductFacts(
  admin: Admin,
  tenantId: string,
  col: "play_product_id" | "app_store_product_id",
  storeProductId: string,
): Promise<OneTimeFacts | null> {
  const { data } = await admin
    .from("tenant_products")
    .select("access_duration_hours, grant_quantity")
    .eq("tenant_id", tenantId)
    .eq(col, storeProductId)
    .maybeSingle();
  if (!data) return null;
  return {
    accessDurationHours: (data.access_duration_hours ?? null) as number | null,
    grantQuantity: Number(data.grant_quantity ?? 0),
  };
}

/**
 * How a one-time purchase grants: "units" credits a balance (a coin pack — grant_quantity > 0, handled by
 * handleConsumablePurchase); "access" grants premium via an entitlement_record (a timed day pass or a
 * permanent store lifetime). grant_quantity is the discriminator — a units product and an access product
 * are different monetization and never the same row. An unknown product (facts null) is treated as access
 * (permanent), the conservative choice for a buyer who already paid.
 */
export function oneTimeKind(facts: OneTimeFacts | null): "units" | "access" {
  return facts && facts.grantQuantity > 0 ? "units" : "access";
}

/**
 * The buyer's current latest live expiry for this store product, so a second timed pass EXTENDS it
 * (stacking) instead of opening a parallel window. Only entitled, still-future records count; a
 * permanent record (expires_at null) means they already own it forever → returned as null (the mapper
 * then grants a fresh window, harmless since the permanent record keeps them premium regardless).
 */
export async function latestOwnedExpiry(
  admin: Admin,
  provider: string,
  appUserId: string,
  storeProductId: string,
  /** This purchase's own transaction — excluded, so a retried registration never stacks onto itself. */
  excludeTxnId: string,
  now: Date = new Date(),
): Promise<Date | null> {
  const { data } = await admin
    .from("entitlement_records")
    .select("expires_at")
    .eq("provider", provider)
    .eq("app_user_id", appUserId)
    .eq("product_id", storeProductId)
    .neq("stable_txn_id", excludeTxnId)
    .in("canonical_state", ["trial", "active", "active_non_renewing", "in_grace_period"])
    .not("expires_at", "is", null)
    .gt("expires_at", now.toISOString())
    .order("expires_at", { ascending: false })
    .limit(1)
    .maybeSingle();
  return data?.expires_at ? new Date(data.expires_at) : null;
}

/**
 * A one-time ACCESS pass was refunded / revoked → flip its entitlement to `refunded` so the buyer loses
 * premium. Reconciled from the STORED record (which holds tenant, product and owner) so the refund is
 * attributed and forwarded exactly like any other lifecycle change. Returns false when there is no record
 * for this transaction — a coin pack (its purchase credited a BALANCE, not an entitlement) or an unknown
 * token: a coin-pack refund is deliberately NOT auto-reversed (the buyer may already have spent the units).
 */
export async function refundOneTimeAccess(
  admin: Admin,
  provider: string,
  stableTxnId: string,
): Promise<boolean> {
  const { data: rec } = await admin
    .from("entitlement_records")
    .select("tenant_id, product_id, app_user_id, is_sandbox")
    .eq("provider", provider)
    .eq("stable_txn_id", stableTxnId)
    .maybeSingle();
  if (!rec) return false;
  const ev: CanonicalEvent = {
    appUserId: rec.app_user_id,
    tenantId: rec.tenant_id ?? null,
    provider,
    productId: rec.product_id ?? "unknown",
    stableTxnId,
    canonicalState: "refunded",
    expiresAt: null,
    willRenew: false,
    inGraceUntil: null,
    isSandbox: !!rec.is_sandbox,
    latestEventTs: new Date().toISOString(),
    country: null,
  };
  // preserveOwner: the store webhook knows the transaction, not our identity namespace — keep the owner.
  await reconcileEntitlement(ev, { preserveOwner: true });
  return true;
}
