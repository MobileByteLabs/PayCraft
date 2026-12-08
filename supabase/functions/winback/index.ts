// supabase/functions/winback/index.ts
//
// Exit-survey answers → win-back decision (paycraft-paywall-analytics, GOAL D3 / D6 / D7).
//
// POST /functions/v1/winback?apiKey=pk_…
// { "apiKey", "deviceRef", "deviceToken"?, "reasonCode", "step", "platform", "sku"?, "freeText"?, "mode"? }
//
// 200 { action: "offer", offer: { id, percentOff, duration, durationInMonths?, expiresAt, lanes } }
//   | { action: "message", message } | { action: "none" }
// 400 unknown_reason / bad_body · 401 invalid_apiKey · 429
// 403 identity_not_verified (the app enforces identity and this device token is not verified) · 503 identity_check_failed
//
// Records the answer (free text only for a reason that asks for it — stored here, never sent to analytics),
// then applies the tenant's rule for that reason. An offer is bound to the buyer (account hash, else device
// hash), at most once per buyer per coupon (DB UNIQUE), expires after the tenant's offer_hours, and lists the
// lanes where its discount exists (Stripe / Razorpay / the Play offer id / the App Store offer id).

import { serve } from "https://deno.land/std@0.208.0/http/server.ts"
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.106.1"
import { preflight, withCors } from "../_shared/cors.ts"
import { redeemableNow } from "../_shared/exit-survey.ts"
import { recordedCountry } from "../_shared/geo.ts"
import { RateLimitError, rateLimitResponse, requireRateLimit } from "../_shared/rate-limit.ts"
import { knob } from "../_shared/rconfig.ts"
import { deviceCaller, identityRefusal, trustedEmail } from "../_shared/device-caller.ts"
import {
  buyerRef,
  exitOfferCoupon,
  lanesFor,
  pickOfferPlan,
  productLookupColumn,
  type OfferCoupon,
} from "../_shared/winback-offer.ts"
import { armCoupon, assignArm, type ArmRow } from "../_shared/experiment-arm.ts"
import { signPromotionalOffer } from "../_shared/appstore-offer.ts"

const CODE = /^[a-z][a-z_]{0,30}$/
const EXIT_OFFER = "exit_offer"
const PLATFORMS = new Set(["android", "ios", "web", "desktop"])

const json = (status: number, body: unknown) =>
  withCors(new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } }))

const str = (v: unknown, max: number): string | null => (typeof v === "string" && v.length > 0 ? v.slice(0, max) : null)

serve(async (req: Request): Promise<Response> => {
  const pre = preflight(req)
  if (pre) return pre
  if (req.method !== "POST") return json(405, { error: "method_not_allowed" })

  const body = await req.json().catch(() => null) as Record<string, unknown> | null
  if (!body) return json(400, { error: "bad_body" })
  const apiKey = str(body.apiKey, 200) ?? new URL(req.url).searchParams.get("apiKey") ?? ""
  const reasonCode = str(body.reasonCode, 31)
  const step = str(body.step, 31)
  const platform = str(body.platform, 10)
  if (!reasonCode || !CODE.test(reasonCode) || !step || !CODE.test(step) || !platform || !PLATFORMS.has(platform)) {
    return json(400, { error: "bad_body" })
  }

  const supabase = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!)
  const { data: tenantId, error: resolveErr } = await supabase.rpc("resolve_tenant", { p_api_key: apiKey })
  if (resolveErr || !tenantId) return json(401, { error: "invalid_apiKey" })

  const ip = req.headers.get("x-forwarded-for")?.split(",")[0].trim() ?? "unknown"
  try {
    await requireRateLimit(supabase, tenantId, ip, "winback", knob("ratelimit_winback_burst"), knob("ratelimit_winback_refill"))
  } catch (e) {
    if (e instanceof RateLimitError) return withCors(rateLimitResponse(e))
    throw e
  }

  // The buyer behind the device token (migration 239's per-app switch): under enforce an unverified device is refused
  // here, before anything is recorded or minted, so a stranger cannot use up another person's one-per-coupon offer.
  const caller = await deviceCaller(supabase, tenantId, str(body.deviceToken, 200), "winback")
  const refused = identityRefusal(caller)
  if (refused) return json(refused.status, { error: refused.error })

  const { data: survey } = await supabase.from("tenant_exit_survey")
    .select("enabled,reasons,offer_hours,exit_offer_enabled,exit_offer_coupon_id").eq("tenant_id", tenantId).maybeSingle()
  const reasons = (survey?.reasons ?? []) as Array<{ code: string; enabled?: boolean; action?: string; message?: string; coupon_id?: string; free_text?: boolean }>
  // "exit_offer": the discount shown first on close (migration 226) — not a survey answer, nothing is recorded.
  const isExitOffer = reasonCode === EXIT_OFFER
  // The buyer's A/B arm (227) decides their win-back discount — off, or its own coupon — for the exit offer and every
  // survey answer alike. Resolved here from the device, so it works on apps that never heard of the arm.
  const arm = await buyerArm(supabase, tenantId, str(body.deviceRef, 100))
  const exitCoupon = exitOfferCoupon(survey, arm)
  const reason = isExitOffer
    ? (exitCoupon ? { code: EXIT_OFFER, action: "offer", coupon_id: exitCoupon } : undefined)
    : reasons.find((r) => r?.code === reasonCode && r.enabled !== false)
  if (!survey?.enabled || !reason) return json(400, { error: "unknown_reason" })

  // The buyer: their account when the device token is signed in, else the device.
  const deviceRef = str(body.deviceRef, 100)
  const email = trustedEmail(caller)
  const userRef = await buyerRef(tenantId, email, deviceRef)
  const mode = (req.headers.get("x-paycraft-mode") ?? str(body.mode, 4) ?? "").toLowerCase() === "test" ? "test" : "live"
  const sentSku = str(body.sku, 100)
  // Shipped SDKs send the plan's product id here; resolve either form, and record the real SKU.
  let product: { id: string; sku: string; app_store_product_id: string | null; play_product_id?: string | null } | null = null
  if (sentSku) {
    const { data: p } = await supabase.from("tenant_products").select("id,sku,app_store_product_id,play_product_id")
      .eq("tenant_id", tenantId).eq(productLookupColumn(sentSku), sentSku).maybeSingle()
    product = p ?? null
  }
  const sku = product?.sku ?? sentSku

  if (!isExitOffer) await supabase.from("exit_survey_responses").insert({
    tenant_id: tenantId, user_ref: userRef, device_ref: deviceRef, step, reason_code: reasonCode,
    free_text: reason.free_text ? str(body.freeText, 500) : null,
    platform, country: recordedCountry(req), sku, mode,
  })

  if (reason.action === "message" && reason.message) return json(200, { action: "message", message: reason.message })
  const couponId = isExitOffer ? reason.coupon_id : armCoupon(reason.coupon_id, arm)
  if (reason.action !== "offer" || !couponId || !userRef) return json(200, { action: "none" })

  const { data: coupon } = await supabase.from("tenant_coupons")
    .select("id,percent_off,duration,duration_in_months,active,redeem_by,max_redemptions,times_redeemed,stripe_coupon_id,stripe_promotion_code_id,razorpay_offer_id,googleplay_offer_ids,appstore_offer_ids")
    .eq("tenant_id", tenantId).eq("id", couponId).maybeSingle()
  if (!coupon || !redeemableNow(coupon as OfferCoupon)) return json(200, { action: "none" })

  // The buyer's Play plan can't carry this discount (e.g. "3 months" on an annual plan). An app that follows the
  // returned sku (`planSwitch`, SDK ≥ 3.0.17) gets it on a plan that can — Monthly first. An older app would show the
  // discount on its own plan and Play would charge the full price, so it gets no offer at all.
  const offerIds = (coupon as OfferCoupon).googleplay_offer_ids ?? {}
  const playLaneMissing = platform === "android" && !!product?.play_product_id && !offerIds[product.id]
  if (playLaneMissing) {
    const alt = body.planSwitch === true && Object.keys(offerIds).length
      ? pickOfferPlan((await supabase.from("tenant_products").select("id,sku,app_store_product_id,play_product_id,interval")
        .eq("tenant_id", tenantId).in("id", Object.keys(offerIds))).data ?? [])
      : null
    if (!alt) return json(200, { action: "none" })
    product = alt
  }
  const offerSku = product?.sku ?? sku

  const expiresAt = new Date(Date.now() + Number(survey.offer_hours ?? 48) * 3600 * 1000).toISOString()
  const { data: offer, error: offerErr } = await supabase.from("winback_offers")
    .insert({ tenant_id: tenantId, user_ref: userRef, coupon_id: coupon.id, reason_code: reasonCode, sku: offerSku, expires_at: expiresAt })
    .select("id,expires_at").single()
  // A unique violation means this buyer already had this offer (GOAL D7): nothing more to give.
  if (offerErr || !offer) return json(200, { action: "none" })

  const lanes: Record<string, unknown> = lanesFor(coupon as OfferCoupon, product?.id ?? null)
  // iOS: StoreKit applies a promotional offer only with a signature from the app's In-App Purchase key, over
  // this product, offer and the purchase's appAccountToken. No key / no App Store product → no App Store lane.
  lanes.app_store = platform === "ios" && lanes.app_store && product?.app_store_product_id
    ? await signedAppStoreOffer(supabase, tenantId, product.app_store_product_id, String(lanes.app_store), str(body.appAccountToken, 36))
    : null
  return json(200, {
    action: "offer",
    offer: {
      id: offer.id,
      percentOff: coupon.percent_off,
      duration: coupon.duration ?? "once",
      ...(coupon.duration_in_months != null ? { durationInMonths: coupon.duration_in_months } : {}),
      expiresAt: offer.expires_at,
      ...(offerSku ? { sku: offerSku } : {}),
      lanes,
    },
  })
})

/** The App Store lane of an offer: Apple's signed promotional offer, or null when the tenant's key is not set up. */
async function signedAppStoreOffer(
  // deno-lint-ignore no-explicit-any
  supabase: any,
  tenantId: string,
  productId: string,
  offerId: string,
  appAccountToken: string | null,
) {
  try {
    const { data } = await supabase.rpc("tenant_providers_decrypt_store_key", { p_tenant_id: tenantId, p_provider: "app_store" })
      .maybeSingle()
    const cfg = (data?.config ?? {}) as Record<string, string>
    if (!data?.credential || !cfg.key_id || !cfg.bundle_id) return null
    return await signPromotionalOffer({ keyId: cfg.key_id, privateKeyPem: data.credential }, {
      bundleId: cfg.bundle_id, productId, offerId, appAccountToken, nonce: crypto.randomUUID(), timestamp: Date.now(),
    })
  } catch (e) {
    console.warn(`winback: App Store offer signing failed for tenant ${tenantId}: ${(e as Error).message}`)
    return null
  }
}

/** The device's arm of the tenant's running experiment (the SDK's own assignment), or null. */
async function buyerArm(
  // deno-lint-ignore no-explicit-any
  supabase: any,
  tenantId: string,
  deviceRef: string | null,
): Promise<ArmRow | null> {
  if (!deviceRef) return null
  const { data } = await supabase.from("paywall_experiments").select("key,variants")
    .eq("tenant_id", tenantId).eq("status", "running").maybeSingle()
  return data?.key ? assignArm(data.key, (data.variants ?? []) as ArmRow[], deviceRef) : null
}
