import { syncProductToStripe, toStripeInterval, type PriceInput } from "@/lib/stripe-product-sync"
import { syncProductToRazorpay } from "@/lib/razorpay-product-sync"
import { syncProductToCashfree } from "@/lib/cashfree-product-sync"
import { syncInAppProductToGooglePlay } from "./googleplay-inapp-sync"
import { syncInAppPurchaseToAppStore } from "./appstore-inapp-sync"
import { syncProductToGooglePlay } from "@/lib/googleplay-product-sync"
import { syncProductToAppStore } from "@/lib/appstore-product-sync"
import { createClient } from "@/lib/supabase-server"
import { getConnectedStripeClient } from "@/lib/stripe-client"
import { effectiveTrialDays } from "@/lib/trial-rule"

interface SyncOptions {
  tenantId: string
  productId: string
  body: Record<string, any>
  existingStripeProductId?: string
  existingPrices?: Record<string, string>
  /**
   * TEST-mode product + price ids. Separate since 147, for the reason 141 records for Razorpay:
   * handing the LIVE product id to a TEST sync asks Stripe to update a live object with a test key,
   * which fails with "a similar object exists in test mode" — or, worse, succeeds against a
   * same-named test object and re-registers it as live.
   */
  existingStripeProductIdTest?: string
  existingPricesTest?: Record<string, string>
  existingRazorpayPlanIds?: Record<string, string>
  /** TEST-mode plan ids. Separate since 141 — reusing the live map in a test sync re-registers a live plan id as test. */
  existingRazorpayPlanIdsTest?: Record<string, string>
  existingPlayProductId?: string
  existingAppStoreProductId?: string
  /**
   * Sync only ONE provider this invocation. Cloudflare's free Workers/Pages tier
   * caps a single request at 50 subrequests; the full 5-provider fan-out exceeds
   * that, so callers on the free tier sync provider-by-provider (5 requests) and
   * each stays well under the cap. Result is merged into the existing sync_state.
   */
  onlyProvider?: "stripe" | "razorpay" | "cashfree" | "google_play" | "app_store"
  /**
   * When set, runProductSync emits a `sync_events` row per (product × provider)
   * start + result so the dashboard can show a live, human-readable progress
   * dialog. [productName] labels the events; all events share this [runId].
   */
  runId?: string
  productName?: string
}

const PROVIDER_LABEL: Record<string, string> = {
  stripe: "Stripe",
  razorpay: "Razorpay",
  cashfree: "Cashfree",
  google_play: "Google Play",
  app_store: "App Store",
}

/** Human, per-provider result line for the live sync dialog. */
function providerSyncMessage(label: string, product: string, entry: ProviderSyncEntry): string {
  switch (entry.status) {
    case "synced":
      return `${label}: ${product} synced`
    case "draft":
      return `${label}: ${product} base synced — offer pending (${entry.reason ?? entry.warning ?? "draft"})`
    case "skipped":
      return `${label}: skipped — ${entry.reason ?? "not applicable"}`
    case "failed":
      return `${label}: failed — ${entry.error ?? entry.reason ?? "error"}`
    default:
      return `${label}: ${entry.status}`
  }
}

/**
 * Resolve the free-trial length (in days) for ONE platform from a product body.
 *
 * Per-platform model (migration 087): `body.trial_per_platform` is a JSONB map
 * `{"android":30,"ios":14,"web":7,"desktop":14}` — a key PRESENT with an int means a
 * trial of that many days on that platform; a key ABSENT/null means NO trial there.
 * Returning 0 signals "no trial on this platform" — the W2 teardown then removes any
 * existing offer for that provider automatically.
 *
 * Legacy fallback: when `trial_per_platform` is absent/empty, the ONE trial rule (`lib/trial-rule.ts`)
 * fanned to every platform — an unset `trial_duration_days` is 7 days, as the web already serves it.
 *
 *   platformKey ∈ 'android' (Google Play) | 'ios' (App Store) | 'web' | 'desktop'
 */
export function resolvePlatformTrialDays(body: Record<string, any>, platformKey: string): number {
  const perPlatform = body.trial_per_platform
  if (perPlatform && typeof perPlatform === "object" && Object.keys(perPlatform).length > 0) {
    return Number(perPlatform[platformKey] ?? 0)
  }
  return effectiveTrialDays(body) // same rule as /config + checkout-initiate: unset length → 7 days
}

function buildPriceInputs(body: Record<string, any>): PriceInput[] {
  if (Array.isArray(body.pricing_rows) && body.pricing_rows.length > 0) {
    return body.pricing_rows.map((r: { currency: string; amount_cents: number }) => ({
      currency: r.currency,
      amountCents: r.amount_cents,
    }))
  }
  if (body.base_price_cents && body.base_currency) {
    return [{ currency: body.base_currency, amountCents: body.base_price_cents }]
  }
  return []
}

/**
 * Best-effort Stripe sync. Returns a STRUCTURED status so the durable sync-state
 * layer can show precise per-provider results + reasons (not connected → skipped;
 * real error → failed + reason; success → synced). Never throws.
 */
export async function stripeSyncProduct(
  supabase: ReturnType<typeof createClient>,
  opts: SyncOptions,
): Promise<{ ok?: boolean; skipped?: boolean; error?: string; reason?: string }> {
  const {
    tenantId, productId, body,
    existingStripeProductId, existingPrices,
    existingStripeProductIdTest, existingPricesTest,
  } = opts
  try {
    // Unified status check — recognizes BOTH the OAuth Connect path and the
    // Manual API keys path. The old code only checked tenant_stripe_connect
    // (OAuth) and silently skipped manual-keys tenants, which is why products
    // created post-Manual-connection never landed in Stripe.
    const { data: connect, error: connectErr } = await supabase
      .rpc("tenant_stripe_provider_status", { p_tenant_id: tenantId })
      .single<{ source: string | null; account_id: string | null; livemode: boolean }>()
    if (connectErr || !connect?.source) return { skipped: true, reason: "Stripe is not connected" }

    const prices = buildPriceInputs(body)
    if (!prices.length) return { skipped: true, reason: "no pricing configured for this product" }

    // Web PSPs (Stripe / Razorpay / Cashfree) all check out through the SAME
    // web-checkout product, which carries ONE trial_period_days — so web + desktop
    // cannot have different trial lengths here. Use the 'web' value, falling back to
    // 'desktop' when only desktop is configured. (Native stores get their own value:
    // Google Play → 'android', App Store → 'ios'.)
    const trialDays =
      resolvePlatformTrialDays(body, "web") || resolvePlatformTrialDays(body, "desktop")

    // Sync into EVERY configured mode, not just the preferred one.
    //
    // This used to write links under `connect.livemode ? "live" : "test"` — one map, chosen for the
    // tenant. With a live key present that is always "live", so `test_payment_links` stayed `{}`
    // forever. `/config` then filters out any provider whose per-sku map is empty (correctly — a
    // provider with no link is a dead checkout button), so every `pk_test_` build saw
    // `Providers = 0` on a tenant with four connected providers. Observed on cappy.
    //
    // A Connect (OAuth) tenant still has exactly one account and one mode; only manual-key tenants
    // can hold both slots, and for those both are now kept in step.
    const { data: keyStatus } = await supabase
      .rpc("tenant_providers_status", { p_tenant_id: tenantId, p_provider: "stripe" })
      .single<{ test_key_id: string | null; live_key_id: string | null }>()

    const modes: ("live" | "test")[] = connect.source === "oauth"
      ? [connect.livemode ? "live" : "test"]
      : ([keyStatus?.live_key_id ? "live" : null, keyStatus?.test_key_id ? "test" : null]
          .filter(Boolean) as ("live" | "test")[])
    if (modes.length === 0) modes.push(connect.livemode ? "live" : "test")

    let lastResult: Awaited<ReturnType<typeof syncProductToStripe>> | null = null
    // Per-mode results, kept APART. `lastResult` alone is what produced the 147 defect: `modes` is
    // live-first, so the final iteration is TEST, and recording "the last successful sync" wrote
    // test product/price ids into the columns live checkout reads.
    const stripeResultsByMode = new Map<"live" | "test", Awaited<ReturnType<typeof syncProductToStripe>>>()
    const modeErrors: string[] = []
    for (const mode of modes) {
      // One mode failing must not abandon the other — a missing test account is not a reason to
      // leave live unsynced, and vice versa.
      try {
        const result = await syncProductToStripe(
          tenantId,
          productId,
          body.display_name,
          body.type,
          toStripeInterval(body.interval),
          prices,
          mode === "test"
            ? { stripeProductId: existingStripeProductIdTest, existingPrices: existingPricesTest }
            : { stripeProductId: existingStripeProductId, existingPrices },
          trialDays,
          connect.source === "oauth" ? undefined : mode,
          supabase,
        )
        lastResult = result
        // OAuth tenants carry a single account whose livemode the token decides; `mode` is the loop
        // variable in both cases and is the only thing that knows which Stripe account `result`
        // came from, so attribute here rather than after the loop.
        stripeResultsByMode.set(mode, result)
        // Nest under the product's SKU so multi-product tenants don't overwrite
        // each other's currency entries. Migration 070 introduced this RPC.
        await supabase.rpc("tenant_providers_merge_payment_links", {
          p_tenant_id: tenantId,
          p_provider: "stripe",
          p_mode: mode,
          p_sku: body.sku,
          p_payment_links: result.paymentLinksByCurrency,
        })
      } catch (e: any) {
        // KEEP the reason. This used to log and discard, so every mode-level failure collapsed into
        // one generic sentence recorded in sync_state — and the actual cause (a revoked key, a
        // refused RPC, a Stripe validation error) existed only in a Worker log nobody reads. A
        // failure that cannot be diagnosed from the record it writes is barely better than a silent one.
        const msg = e?.message ?? String(e)
        modeErrors.push(`${mode}: ${msg}`)
        console.error(`[products] stripe ${mode} sync failed:`, msg)
      }
    }
    if (!lastResult) {
      return {
        error:
          "stripe sync failed for every configured mode" +
          (modeErrors.length ? ` — ${modeErrors.join("; ")}` : ""),
      }
    }

    // Product/price ids are ACCOUNT-scoped, so each mode's ids are recorded against that mode
    // (migration 147). This used to write `lastResult` into the live columns — and `modes` is
    // live-first, so the last iteration is TEST. Measured 2026-10-06 on cappy + reels-downloader:
    // 7 products whose live columns held test-mode ids, which Stripe rejected with "a similar
    // object exists in test mode, but a live mode key was used". The RPC refuses a mode it does not
    // recognise rather than defaulting to live.
    for (const [m, res] of stripeResultsByMode) {
      await supabase.rpc("tenant_products_set_stripe_ids", {
        p_id: productId,
        p_stripe_product_id: res.stripeProductId,
        p_stripe_price_id_by_currency: res.pricesByCurrency,
        p_mode: m,
      })
    }
    return { ok: true }
  } catch (e: any) {
    console.error("[products] stripe sync failed:", e.message)
    return { error: e?.message ?? String(e) }
  }
}

/**
 * Best-effort Razorpay sync — failures are logged, never surface to the caller.
 */
export async function razorpaySyncProduct(
  supabase: ReturnType<typeof createClient>,
  opts: SyncOptions,
): Promise<{ ok: boolean; error?: string; warning?: string; reason?: string }> {
  const { tenantId, productId, body, existingRazorpayPlanIds, existingRazorpayPlanIdsTest } = opts
  try {
    // Check Razorpay connection status (live keys preferred; fall back to test).
    const { data: rpStatus } = await supabase
      .rpc("tenant_providers_status", { p_tenant_id: tenantId, p_provider: "razorpay" })
      .single<{ test_key_id: string | null; live_key_id: string | null; connected: boolean }>()
    if (!rpStatus?.connected) return { ok: false, error: "Razorpay is not connected for this tenant" }

    // Every configured mode, not just the preferred one — see the note in stripeSyncProduct. The
    // old `live_key_id ? "live" : "test"` left `test_payment_links` empty on any tenant that had a
    // live key, and `/config` drops providers whose per-sku map is empty.
    const prices = buildPriceInputs(body)
    if (!prices.length) return { ok: false, error: "no pricing rows for this product" }

    const modes = ([rpStatus.live_key_id ? "live" : null, rpStatus.test_key_id ? "test" : null]
      .filter(Boolean) as ("live" | "test")[])
    if (modes.length === 0) modes.push("test")

    let lastResult: Awaited<ReturnType<typeof syncProductToRazorpay>> | null = null
    const rzResultsByMode = new Map<"live" | "test", Awaited<ReturnType<typeof syncProductToRazorpay>>>()
    const rzModeErrors: string[] = []
    for (const mode of modes) {
      try {
        const result = await syncProductToRazorpay(
          tenantId,
          productId,
          body.display_name,
          body.type,
          body.interval ?? null,
          prices,
          mode,
          mode === "test" ? existingRazorpayPlanIdsTest : existingRazorpayPlanIds,
          supabase,
        )
        lastResult = result
        rzResultsByMode.set(mode, result)
        await supabase.rpc("tenant_providers_merge_payment_links", {
          p_tenant_id: tenantId,
          p_provider: "razorpay",
          p_mode: mode,
          p_sku: body.sku,
          p_payment_links: result.paymentLinksByCurrency,
        })
      } catch (e: any) {
        // Same reasoning as stripe above: keep the cause, do not collapse it to a generic sentence.
        const msg = e?.message ?? String(e)
        rzModeErrors.push(`${mode}: ${msg}`)
        console.error(`[products] razorpay ${mode} sync failed:`, msg)
      }
    }
    if (!lastResult) {
      return {
        ok: false,
        error:
          "razorpay sync failed for every configured mode" +
          (rzModeErrors.length ? ` — ${rzModeErrors.join("; ")}` : ""),
      }
    }

    // Write EACH mode's ids to its own column. This used to run once, after the loop, with
    // `lastResult` — so a live-then-test sync recorded the TEST plan ids in the column live
    // checkout reads. `rzResultsByMode` keeps them apart, and the RPC refuses a mode it does not
    // recognise rather than defaulting to live.
    for (const [m, res] of rzResultsByMode) {
      await supabase.rpc("tenant_products_set_razorpay_ids", {
        p_id: productId,
        p_razorpay_plan_id_by_currency: res.planIdsByCurrency,
        p_mode: m,
      })
    }

    // Nothing landed and every currency was rejected by Razorpay → tell the
    // operator exactly what to do (Razorpay is INR-first; USD-only products need
    // an INR price, or International payments enabled on the Razorpay account).
    const created =
      Object.keys(lastResult.planIdsByCurrency).length +
      Object.keys(lastResult.paymentLinksByCurrency).length
    if (created === 0 && lastResult.skippedCurrencies.length > 0) {
      return {
        ok: false,
        error: `Razorpay does not accept ${lastResult.skippedCurrencies.join(", ")} for this account. Add an INR price for this product (or enable International payments on Razorpay).`,
      }
    }
    // A PLAN is not a CHECKOUT. Razorpay issues no reusable link for a Plan, so a subscription that
    // synced its plan but produced no auth-link has nothing the paywall CTA can open — and this used
    // to return ok:true regardless, which is why "razorpay: ok" sat next to a Continue button that
    // threw "no checkout URL for currency INR" on a device.
    //
    // Still ok:true — the plan landed and that is real progress — but the reason the checkout half
    // failed now travels with it instead of dying in a bare `catch {}`.
    // Local state claimed a plan that Razorpay does not have. Recreating it silently would hide the
    // fact that this tenant's stored ids had drifted from the provider — usually a swapped key mode
    // or a re-connected merchant account, both of which an operator needs to know about.
    const recreated = lastResult.recreatedPlanIds ?? []
    const linkFailures = Object.entries(lastResult.linkFailuresByCurrency ?? {})
    const recreatedNote = recreated.length
      ? ` Recreated ${recreated.length} plan(s) missing at Razorpay (${recreated.join(", ")}).`
      : ""
    if (Object.keys(lastResult.paymentLinksByCurrency).length === 0 && linkFailures.length > 0) {
      // `reason`, NOT `warning`. A warning classifies the provider as DRAFT, which the UI renders
      // next to "synced" peers and reads as unfinished work an operator should go finish. For a
      // recurring plan there is nothing to finish: Razorpay cannot issue a reusable link for a
      // subscription, so a plan with no link IS the complete, correct end state. Checkout is served
      // per customer by functions/v1/checkout-initiate, which the SDK calls on Continue.
      //
      // Reporting it as draft was my own regression: the message was written before that lane
      // existed, when "no link" genuinely did mean a dead CTA.
      return {
        ok: true,
        reason:
          recreatedNote.trim() +
          (recreatedNote ? " " : "") +
          `Synced as plan(s); no reusable checkout link by design — ` +
          linkFailures.map(([ccy, why]) => `${ccy}: ${why}`).join("; ") +
          `. Checkout is created per customer at functions/v1/checkout-initiate.`,
      }
    }
    // A recreated plan is worth SAYING, not worth downgrading the status for — the catalogue is
    // correct once it is recreated.
    if (recreatedNote) return { ok: true, reason: recreatedNote.trim() }
    return { ok: true }
  } catch (e: any) {
    // The Razorpay SDK rejects with a PLAIN OBJECT { statusCode, error: { code,
    // description, ... } } — NOT an Error instance — so e.message is undefined.
    // Dig out the real reason (e.g. "Currency is not supported") and surface it
    // instead of swallowing the failure behind a generic "check credentials".
    const detail =
      e?.error?.description ??
      e?.error?.error?.description ??
      e?.message ??
      (typeof e === "object" ? JSON.stringify(e) : String(e))
    const code = e?.statusCode ?? e?.error?.code
    const msg = `Razorpay${code ? ` [${code}]` : ""}: ${detail}`
    console.error("[products] razorpay sync failed:", msg)
    return { ok: false, error: msg }
  }
}

/**
 * Best-effort Cashfree sync — same shape as Stripe / Razorpay. Skips when
 * Cashfree isn't connected for this tenant; logs failures without
 * surfacing to caller.
 */
export async function cashfreeSyncProduct(
  supabase: ReturnType<typeof createClient>,
  opts: SyncOptions,
): Promise<{ ok?: boolean; skipped?: boolean; error?: string; reason?: string }> {
  const { tenantId, productId, body } = opts
  try {
    const { data: status } = await supabase
      .rpc("tenant_providers_status", { p_tenant_id: tenantId, p_provider: "cashfree" })
      .single<{ test_key_id: string | null; live_key_id: string | null; connected: boolean }>()
    if (!status?.connected) return { skipped: true, reason: "Cashfree is not connected" }

    const prices = buildPriceInputs(body)
    if (!prices.length) return { skipped: true, reason: "no pricing configured for this product" }

    // Every configured mode — see the note in stripeSyncProduct. Cashfree shared the same
    // `live_key_id ? "live" : "test"` single-mode choice, so a live-keyed tenant never produced a
    // test link and `/config` dropped the provider from every `pk_test_` build.
    const modes = ([status.live_key_id ? "live" : null, status.test_key_id ? "test" : null]
      .filter(Boolean) as ("live" | "test")[])
    if (modes.length === 0) modes.push("test")

    let synced = 0
    let lastSkipReason: string | null = null
    for (const mode of modes) {
      try {
        // Decrypt the key pair via the same RPC as Stripe — service_role can
        // pull it directly. For dashboard-side calls the user's session also
        // works via tenant_admins check.
        const { data: decrypted } = await supabase
          .rpc("tenant_providers_decrypt_key", {
            p_tenant_id: tenantId,
            p_provider: "cashfree",
            p_mode: mode,
          })
          .single<{ secret_key: string; key_id: string }>()
        if (!decrypted?.secret_key || !decrypted?.key_id) {
          lastSkipReason = "Cashfree credentials could not be read"
          continue
        }

        const result = await syncProductToCashfree(
          tenantId,
          productId,
          body.display_name,
          body.type,
          prices,
          decrypted.key_id,
          decrypted.secret_key,
          mode,
        )

        // Cashfree only supports one-time INR links today (subscriptions self-skip in
        // syncProductToCashfree, returning no links) — that's a SKIP, not a failure.
        if (Object.keys(result.paymentLinksByCurrency).length === 0) {
          lastSkipReason =
            body.type === "subscription"
              ? "Cashfree does not support subscriptions — use Razorpay/Stripe or UPI Autopay for recurring"
              : "Cashfree returned no payment link (only one-time INR is supported)"
          continue
        }

        await supabase.rpc("tenant_providers_merge_payment_links", {
          p_tenant_id: tenantId,
          p_provider: "cashfree",
          p_mode: mode,
          p_sku: body.sku,
          p_payment_links: result.paymentLinksByCurrency,
        })
        synced++
      } catch (e: any) {
        console.error(`[products] cashfree ${mode} sync failed:`, e?.message ?? e)
      }
    }
    if (synced === 0) {
      return { skipped: true, reason: lastSkipReason ?? "Cashfree sync produced no links" }
    }
    return { ok: true }
  } catch (e: any) {
    console.error("[products] cashfree sync failed:", e.message)
    return { error: e?.message ?? String(e) }
  }
}

/**
 * Best-effort Google Play sync — creates/updates the Play subscription (+ base
 * plan) for this product when the tenant has stored google_play credentials.
 * Same shape as cashfreeSyncProduct: probe status → decrypt tenant creds →
 * call the real Play Developer API → write the resulting product id back into
 * tenant_products.play_product_id. Failures are logged, never surfaced.
 *
 * Only subscription-type products are synced to a native store; one-time /
 * lifetime products are handled by the web-PSP lanes.
 */
export async function googlePlaySyncProduct(
  supabase: ReturnType<typeof createClient>,
  opts: SyncOptions,
): Promise<{ error?: string; warning?: string; skipped?: boolean; reason?: string }> {
  const { tenantId, productId, body, existingPlayProductId } = opts
  try {
    // Managed products (consumable / one-time) are a DIFFERENT Play resource — `inappproducts`,
    // not `monetization.subscriptions` — so they route to their own module below rather than being
    // skipped. Until 2026-10-20 this returned "native stores only sync subscription products",
    // which was honest but meant a coin pack could never reach Play through PayCraft at all.
    const isManagedProduct = body.type === "consumable" || body.type === "one_time"

    const { data: status } = await supabase
      .rpc("tenant_providers_store_status", { p_tenant_id: tenantId, p_provider: "google_play" })
      .single<{ connected: boolean; config: Record<string, any> }>()
    if (!status?.connected) return { error: "Google Play is not connected for this tenant" }

    const { data: decrypted } = await supabase
      .rpc("tenant_providers_decrypt_store_key", { p_tenant_id: tenantId, p_provider: "google_play" })
      .single<{ credential: string | null; config: Record<string, any> }>()
    if (!decrypted?.credential) return { error: "no stored Google Play service-account credential" }
    const packageName = decrypted.config?.package_name
    if (!packageName) {
      return {
        error:
          "Google Play is on for this app but has no package name — add it on Providers ▸ Google Play, " +
          "or switch Google Play off if this app is not sold there",
      }
    }

    const prices = buildPriceInputs(body).map((p) => ({
      currency: p.currency,
      amountCents: p.amountCents,
    }))

    // Free-trial length drives a FREE_TRIAL offer on the base plan so the Play
    // cart actually grants the trial the paywall advertises (Subscriptions policy).
    // Android reads the per-platform 'android' value (0 → W2 teardown removes the offer).
    const trialDays = resolvePlatformTrialDays(body, "android")

    if (isManagedProduct) {
      const inapp = await syncInAppProductToGooglePlay(
        { serviceAccountJson: decrypted.credential, packageName },
        productId,
        body.sku,
        body.display_name,
        prices,
        typeof body.grant_quantity === "number" ? body.grant_quantity : null,
        existingPlayProductId,
        body.store_description ?? null,
      )
      if (inapp.error) return { error: inapp.error }
      await supabase.rpc("tenant_products_set_store_ids", {
        p_id: productId,
        p_play_product_id: inapp.playProductId,
        p_app_store_product_id: null,
      })
      // Same reporting discipline as the subscription path: a managed product that exists but is
      // not yet purchasable is a WARNING the operator must see, never a silent success.
      if (!inapp.active) {
        return {
          warning:
            "synced, but the Play managed product is not active — publish the app on Play (upload an APK/AAB), then re-sync",
        }
      }
      return {}
    }

    const result = await syncProductToGooglePlay(
      { serviceAccountJson: decrypted.credential, packageName },
      productId,
      body.sku,
      body.display_name,
      body.interval ?? null,
      prices,
      existingPlayProductId,
      trialDays,
      // Store listing copy the operator wrote; each store truncates to its own ceiling.
      body.store_description ?? null,
    )

    await supabase.rpc("tenant_products_set_store_ids", {
      p_id: productId,
      p_play_product_id: result.playProductId,
      p_app_store_product_id: null,
    })
    // The product synced, but its base plan may still be DRAFT (Play blocks
    // activation until the app is published). Surface that as a non-fatal
    // warning so the operator knows to upload an APK + re-sync, rather than
    // believing the subscription is already live/purchasable.
    if (!result.activated) {
      return {
        warning:
          result.activationError ??
          "synced, but the Play base plan is still DRAFT — publish the app on Play (upload an APK/AAB), then re-sync to activate it",
      }
    }
    // Base plan is live but the trial offer isn't — the paywall would advertise a
    // trial the cart can't grant. Surface it so the operator fixes it before ship.
    if (trialDays > 0 && result.trialOfferActivated === false) {
      return {
        warning:
          result.trialOfferError ??
          `base plan is live but the ${trialDays}-day free-trial offer is still DRAFT — re-sync after the app is published to activate it`,
      }
    }
    // Sellable, but narrower than configured. `reason`, not `warning`: the sync genuinely succeeded
    // and the product IS purchasable — calling it unfinished would misdescribe a correct end state,
    // while staying silent is how a plan sold in one country for months read as fully synced.
    const notes = [
      result.regionWarning,
      result.derivedDescription
        ? "Play store description was auto-generated from the product name — write one in the product form"
        : undefined,
    ].filter(Boolean)
    if (notes.length > 0) {
      return { reason: notes.join(" · ") }
    }
    return {}
  } catch (e: any) {
    const msg = e?.message ?? String(e)
    console.error("[products] google play sync failed:", msg)
    return { error: msg }
  }
}

/**
 * Best-effort App Store Connect sync — creates/updates the ASC subscription (+
 * group, + price) for this product when the tenant has stored app_store
 * credentials, then writes the ASC productId back into
 * tenant_products.app_store_product_id. Same best-effort contract as above.
 */
export async function appStoreSyncProduct(
  supabase: ReturnType<typeof createClient>,
  opts: SyncOptions,
): Promise<{ error?: string; warning?: string; skipped?: boolean; reason?: string }> {
  const { tenantId, productId, body, existingAppStoreProductId } = opts
  try {
    // Consumables / one-time unlocks are a different ASC resource (`inAppPurchases`, no
    // subscription group, no cadence, price via a SCHEDULE), so they route to their own module
    // below. Apple — unlike Play — models consumable-ness explicitly, and the type is IMMUTABLE
    // after creation, so it is derived from the PayCraft row rather than defaulted.
    const isInAppPurchase = body.type === "consumable" || body.type === "one_time"

    const { data: status } = await supabase
      .rpc("tenant_providers_store_status", { p_tenant_id: tenantId, p_provider: "app_store" })
      .single<{ connected: boolean; config: Record<string, any> }>()
    if (!status?.connected) return { error: "App Store is not connected for this tenant" }

    const { data: decrypted } = await supabase
      .rpc("tenant_providers_decrypt_store_key", { p_tenant_id: tenantId, p_provider: "app_store" })
      .single<{ credential: string | null; config: Record<string, any> }>()
    if (!decrypted?.credential) return { error: "no stored App Store .p8 private key" }
    const cfg = decrypted.config ?? {}
    const missing = ["key_id", "issuer_id", "bundle_id"].filter((k) => !cfg[k])
    if (missing.length > 0) {
      return {
        error:
          `App Store is on for this app but has no ${missing.join(", ")} — add it on Providers ▸ App Store, ` +
          "or switch the App Store off if this app is not sold there",
      }
    }

    const prices = buildPriceInputs(body).map((p) => ({
      currency: p.currency,
      amountCents: p.amountCents,
    }))

    // iOS (App Store) reads the per-platform 'ios' value (0 → W2 teardown removes
    // the StoreKit introductory offer).
    const trialDays = resolvePlatformTrialDays(body, "ios")

    if (isInAppPurchase) {
      const iap = await syncInAppPurchaseToAppStore(
        {
          keyId: cfg.key_id,
          issuerId: cfg.issuer_id,
          bundleId: cfg.bundle_id,
          privateKeyP8: decrypted.credential,
        },
        productId,
        body.sku,
        body.display_name,
        body.type,
        prices,
        typeof body.grant_quantity === "number" ? body.grant_quantity : null,
        existingAppStoreProductId,
        body.store_description ?? null,
        typeof body.access_duration_hours === "number" ? body.access_duration_hours : null,
      )
      if (iap.error) return { error: iap.error }
      await supabase.rpc("tenant_products_set_store_ids", {
        p_id: productId,
        p_play_product_id: null,
        p_app_store_product_id: iap.appStoreProductId,
      })
      // MISSING_METADATA is the NORMAL state of a freshly created IAP — it needs a localization,
      // a price and a review screenshot before it can be submitted. Reported as a warning so the
      // operator knows there is a step left, never as success and never as failure.
      if (iap.warning || iap.state === "MISSING_METADATA") {
        return {
          warning:
            iap.warning ??
            "synced, but the App Store in-app purchase is still MISSING_METADATA — add a review screenshot in App Store Connect, then submit it with your next app version",
        }
      }
      return {}
    }

    const result = await syncProductToAppStore(
      {
        keyId: cfg.key_id,
        issuerId: cfg.issuer_id,
        bundleId: cfg.bundle_id,
        // The operator's own paywall screenshot, set on the App Store provider page. Threaded
        // through rather than fetched inside the sync so the credential resolution stays in one
        // place.
        reviewScreenshotUrl: (cfg.review_screenshot_url as string | undefined) ?? null,
        // Rendered from the tenant's live paywall when no capture is supplied, so the App Store
        // requirement is satisfied with no operator action and cannot go stale.
        reviewScreenshotPng: await renderTenantReviewScreenshot(supabase, tenantId),
        privateKeyP8: decrypted.credential,
      },
      productId,
      body.sku,
      body.display_name,
      body.interval ?? null,
      prices,
      existingAppStoreProductId,
      trialDays,
      // Store listing copy the operator wrote; each store truncates to its own ceiling.
      body.store_description ?? null,
    )

    await supabase.rpc("tenant_products_set_store_ids", {
      p_id: productId,
      p_play_product_id: null,
      p_app_store_product_id: result.appStoreProductId,
    })
    // A trial was requested but the StoreKit intro offer didn't set — surface it.
    if (trialDays > 0 && result.introductoryOfferActive === false) {
      const reason =
        result.introductoryOfferError ??
        `App Store subscription synced but the ${trialDays}-day free-trial introductory offer was not set`
      // An unpublished app is a DRAFT state, not a failure: the subscription and its offer
      // are configured correctly and go live with the app. Reporting it as `failed` sends
      // the operator hunting a credential bug that isn't there — the same misdiagnosis the
      // Play path already avoids by classifying a DRAFT base plan as a warning.
      return result.appNotPublished === true ? { warning: reason } : { error: reason }
    }
    // Trial IS live but does not reach every priced territory — customers outside the
    // covered storefronts see the paywall's trial promise and get charged immediately.
    if (result.introductoryOfferWarning) {
      return { warning: result.introductoryOfferWarning }
    }
    // Incomplete territory pricing is a WARNING, not a note: App Store Connect holds such a
    // subscription in MISSING_METADATA, so it cannot be submitted or sold at all. Reporting it
    // alongside the informational notes would let a product that is unsellable read as `synced`.
    if (result.pricingWarning) {
      return { warning: `pricing incomplete — ${result.pricingWarning}` }
    }
    // The SUBSCRIPTION is fully configured, but the APP's own availability is not — reported rather
    // than swallowed, because the two are separate ASC resources and a perfectly-synced subscription
    // still cannot be sold where the app does not ship. `reason`, not `warning`: the subscription
    // half genuinely succeeded, and downgrading it to "draft" would misdescribe what happened (the
    // same mistake the Razorpay path made when a correct end state was reported as unfinished work).
    // Both are informational: the subscription itself synced. `reason` keeps the status `synced`
    // while still telling the operator what needs their attention — derived store copy especially,
    // since that is customer-facing text a machine wrote.
    const notes = [
      result.localizationWarning,
      result.reviewScreenshotWarning,
      result.appAvailabilityWarning,
    ].filter(Boolean)
    if (notes.length > 0) {
      return { reason: notes.join(" · ") }
    }
    return {}
  } catch (e: any) {
    const msg = e?.message ?? String(e)
    console.error("[products] app store sync failed:", msg)
    return { error: msg }
  }
}

// ─── Durable multi-provider sync orchestrator ────────────────────────────────

/** Per-provider sync outcome recorded to tenant_products.sync_state. */
/**
 * Render this tenant's paywall to a PNG for App Store review, or null when it cannot be rendered.
 *
 * Never throws: a screenshot that cannot be produced must not fail a sync that is otherwise
 * configuring subscriptions correctly — the caller reports the gap instead.
 */
async function renderTenantReviewScreenshot(
  supabase: ReturnType<typeof createClient>,
  tenantId: string,
): Promise<Uint8Array | null> {
  try {
    const { buildReviewScreenshotInput } = await import("@/lib/paywall-review-input")
    const input = await buildReviewScreenshotInput(supabase, tenantId)
    if ("error" in input) return null
    const { renderPaywallReviewScreenshot } = await import("@/lib/paywall-review-screenshot")
    return await renderPaywallReviewScreenshot(input)
  } catch (e) {
    console.warn("[products] paywall review screenshot render failed:", (e as Error)?.message ?? e)
    return null
  }
}

export interface ProviderSyncEntry {
  /**
   * `syncing` is the IN-FLIGHT marker written before the provider call, so a run that dies
   * mid-flight cannot leave the previous run's `synced` standing (see runProductSync). It is never
   * a terminal value: every completed run overwrites it.
   */
  status: "synced" | "draft" | "failed" | "skipped" | "syncing"
  error?: string
  warning?: string
  /**
   * Human reason for a non-`synced` status — ALWAYS set for skipped/failed/draft so
   * the UI never shows an opaque "skipped" without explaining why (not connected /
   * no pricing / product type unsupported / DRAFT-until-published / real error).
   */
  reason?: string
  /**
   * When a `syncing` marker was written. A run killed by the platform (Cloudflare drops a request
   * at 100s) never overwrites its marker, so without a start time an abandoned sync and a running
   * one look identical — and the drift drain, seeing neither, left them stuck forever.
   */
  started_at?: string
}

export interface ProductSyncSummary {
  /** Rollup written to tenant_products.sync_status. */
  status: "synced" | "partial" | "failed"
  /** Per-provider detail — the dashboard shows failures + reasons, and offers retry. */
  providers: Record<string, ProviderSyncEntry>
}

// "Provider not connected / not configured" is a SKIP, never a failure — a tenant
// who only sells on Google Play shouldn't see a "Stripe failed" error.
//
// A store that IS connected (its own key, or the owner's shared account) but has no bundle id / package
// name is NOT in this set: it used to be, so an app inheriting the shared App Store key with no bundle id
// reported every product "synced" while nothing ever reached the App Store.
const NOT_CONNECTED_RE = /not connected|no stored|not configured/i

/**
 * Normalize any provider helper's return into a ProviderSyncEntry. Handles the
 * two shapes across the five helpers: {ok,skipped,error} (Stripe/Cashfree/Razorpay)
 * and {error,warning} (Google Play/App Store). An explicit `skipped` OR a
 * not-connected error → skipped; a `warning` (base synced, trial offer DRAFT) →
 * draft; any other error → failed; otherwise synced.
 */
/**
 * Roll a product's per-provider report statuses up into one `tenant_products.sync_status`.
 *
 * Exported and pure so it is testable: the bulk route derives the terminal status from the reports
 * it collected, and the direction that matters is that a FAILURE never rolls up to `synced`. The
 * bug this guards is not a wrong label, it is laundering a broken sync into a green row — the same
 * family as the 2026-09-17 id-presence inference, one level up.
 *
 * `skipped` (provider not connected) is not a failure and must not hold a product non-synced
 * forever: a tenant on Stripe only would never reach `synced` if an unconnected Play counted
 * against it, and would be re-drained on every run.
 */
export function rollupSyncStatus(statuses: readonly string[]): "synced" | "partial" | "failed" {
  if (statuses.length === 0) return "partial"
  if (statuses.some((s) => s === "failed")) return "failed"
  if (statuses.some((s) => s === "draft")) return "partial"
  if (statuses.every((s) => s === "ok" || s === "skipped")) return "synced"
  return "partial"
}

export function classifyProvider(
  r: { ok?: boolean; skipped?: boolean; error?: string; warning?: string; reason?: string } | undefined,
): ProviderSyncEntry {
  if (!r) return { status: "skipped", reason: "provider returned no result" }
  if (r.skipped) return { status: "skipped", reason: r.reason ?? r.error ?? "not applicable" }
  if (r.error && NOT_CONNECTED_RE.test(r.error)) return { status: "skipped", reason: r.error }
  if (r.error) return { status: "failed", error: r.error, reason: r.error }
  if (r.warning) return { status: "draft", warning: r.warning, reason: r.warning }
  // Carry an informational reason through on SUCCESS too. Dropping it here forced any provider with
  // something to say to declare itself `draft` just to be heard — which is how a correctly-synced
  // Razorpay plan ended up displayed as draft beside its synced peers.
  return { status: "synced", reason: r.reason }
}

/**
 * Run the multi-provider product sync AND record a durable outcome so the live
 * dashboard can sync-on-save, show per-provider results, retry a failed provider
 * with the real reason, and never lose an interrupted sync ("save for later").
 *
 * Contract:
 *   1. Marks the product `syncing` up front (durability: a tab-close / function
 *      kill mid-run leaves a non-terminal state the unsynced banner re-picks up).
 *   2. Fans out to every provider (each self-skips when not connected; none throw).
 *   3. Classifies each: synced / draft (base ok, trial offer DRAFT) / failed / skipped.
 *   4. Records the rollup + per-provider detail via tenant_products_set_sync_state.
 *
 * Every helper now returns STRUCTURED status ({ok,skipped,error} or {error,warning}),
 * so each provider's result is classified precisely — no read-back id inference.
 */
/**
 * Load a product row plus its pricing rows in the shape `runProductSync` expects.
 *
 * Extracted so the single-product route and the bulk drain share ONE definition of "the product
 * payload". Two copies of this select drift the moment a column is added — the new column lands in
 * one path and silently vanishes from the other, which surfaces as a product that syncs correctly
 * when you click it and incorrectly when the drain touches it.
 */
export async function loadProductSyncBody(
  supabase: ReturnType<typeof createClient>,
  tenantId: string,
  productId: string,
): Promise<{ product: any; body: Record<string, any> } | null> {
  const { data: product, error } = await supabase
    .from("tenant_products")
    .select(
      "id, sku, type, display_name, store_description, interval, base_price_cents, base_currency, trial_enabled, trial_duration_days, trial_per_platform, stripe_product_id, stripe_price_id_by_currency, stripe_product_id_test, stripe_price_id_by_currency_test, live_stripe_ids_verified, razorpay_plan_id_by_currency, razorpay_plan_id_by_currency_test, play_product_id, app_store_product_id",
    )
    .eq("tenant_id", tenantId)
    .eq("id", productId)
    .single()
  if (error || !product) return null

  const { data: pricing } = await supabase
    .from("tenant_pricing")
    .select("currency, amount_cents")
    .eq("tenant_id", tenantId)
    .eq("product_id", productId)

  return {
    product,
    body: {
      ...product,
      pricing_rows: (pricing ?? []).map((r: any) => ({
        currency: r.currency,
        amount_cents: r.amount_cents,
      })),
    },
  }
}

/**
 * Load one product and push it to every connected provider — the ONE way a caller that only holds a
 * product id syncs it (the sync route, and every catalogue write through the API / MCP).
 */
export async function syncProductById(
  supabase: ReturnType<typeof createClient>,
  tenantId: string,
  productId: string,
  extra: { runId?: string; onlyProvider?: string } = {},
): Promise<ProductSyncSummary | null> {
  const loaded = await loadProductSyncBody(supabase, tenantId, productId)
  if (!loaded) return null
  return runProductSync(supabase, {
    tenantId,
    productId,
    body: loaded.body,
    productName: loaded.product.display_name,
    runId: extra.runId,
    onlyProvider: extra.onlyProvider as never,
    existingStripeProductId: loaded.product.stripe_product_id ?? undefined,
    existingPrices: loaded.product.stripe_price_id_by_currency ?? undefined,
    existingStripeProductIdTest: loaded.product.stripe_product_id_test ?? undefined,
    existingPricesTest: loaded.product.stripe_price_id_by_currency_test ?? undefined,
    existingRazorpayPlanIds: loaded.product.razorpay_plan_id_by_currency ?? undefined,
    existingRazorpayPlanIdsTest: loaded.product.razorpay_plan_id_by_currency_test ?? undefined,
    existingPlayProductId: loaded.product.play_product_id ?? undefined,
    existingAppStoreProductId: loaded.product.app_store_product_id ?? undefined,
  })
}

/** What a caller is told when a sync outlives [SYNC_ANSWER_BUDGET_MS]: it is still running, not failed. */
export interface ProductSyncPending {
  status: "syncing"
  providers: Record<string, never>
  message: string
}

/** Under the ~60 s at which API and MCP clients give up on a call. */
export const SYNC_ANSWER_BUDGET_MS = 45_000

/**
 * [syncProductById], answered within [budgetMs]. A store sync (App Store pricing across 175 territories)
 * can outlast the caller's own timeout; the caller then saw a transport error for a sync that went on to
 * succeed. Past the budget the sync keeps running — [keepAlive] is the runtime's hold on it (`after`) — and
 * the caller is told so, with where to read the result.
 */
export async function syncProductByIdWithin(
  supabase: ReturnType<typeof createClient>,
  tenantId: string,
  productId: string,
  extra: { runId?: string; onlyProvider?: string } = {},
  keepAlive: (work: Promise<unknown>) => void,
  budgetMs: number = SYNC_ANSWER_BUDGET_MS,
): Promise<ProductSyncSummary | ProductSyncPending | null> {
  const work = syncProductById(supabase, tenantId, productId, extra)
  let timer: ReturnType<typeof setTimeout> | undefined
  const late = new Promise<"late">((resolve) => { timer = setTimeout(() => resolve("late"), budgetMs) })
  const first = await Promise.race([work, late])
  clearTimeout(timer)
  if (first !== "late") return first
  keepAlive(work.catch(() => null))
  return {
    status: "syncing",
    providers: {},
    message: "The sync is still running. Read the product's sync_state in a minute for each provider's result.",
  }
}

export async function runProductSync(
  supabase: ReturnType<typeof createClient>,
  opts: SyncOptions,
): Promise<ProductSyncSummary> {
  const { productId, onlyProvider } = opts

  const runners: Record<string, () => Promise<any>> = {
    stripe: () => stripeSyncProduct(supabase, opts),
    razorpay: () => razorpaySyncProduct(supabase, opts),
    cashfree: () => cashfreeSyncProduct(supabase, opts),
    google_play: () => googlePlaySyncProduct(supabase, opts),
    app_store: () => appStoreSyncProduct(supabase, opts),
  }
  const keys = onlyProvider ? [onlyProvider] : Object.keys(runners)
  const product = opts.productName ?? "product"

  // Stamp `syncing` AND overwrite the per-provider entries for the providers THIS run touches.
  //
  // The opening call used to pass `p_state: null`, and 078's RPC merges with
  // `CASE WHEN p_state IS NULL THEN sync_state ELSE sync_state || p_state END` — so a null
  // preserved the PREVIOUS run's map. When a run then died before its terminal write (serverless
  // timeout), the row was left `sync_status='syncing'` over a `sync_state` that still read
  // `{"stripe":{"status":"synced"}}` from weeks earlier. Measured on cappy's `cappy_plus_guardian`
  // 2026-10-06: stranded `syncing` for 14+ minutes while its state payload claimed every provider
  // had succeeded — a dead run that is indistinguishable from a complete one, which is worse than
  // either a failure or an empty state.
  //
  // Only the keys in THIS run are reset; providers not being synced keep their recorded state,
  // which is the merge semantics the RPC exists for (a single-provider retry must not wipe the rest).
  const startedAt = new Date().toISOString()
  const inFlight = Object.fromEntries(
    keys.map((k) => [k, { status: "syncing", reason: "sync in progress", started_at: startedAt } as ProviderSyncEntry]),
  )
  await supabase.rpc("tenant_products_set_sync_state", {
    p_id: productId,
    p_status: "syncing",
    p_state: inFlight,
  })
  const emit = opts.runId
    ? (phase: string, provider: string | null, status: string | null, message: string) =>
        supabase
          .rpc("sync_event_emit", {
            p_run_id: opts.runId,
            p_tenant_id: opts.tenantId,
            p_product_id: productId,
            p_product_name: opts.productName ?? null,
            p_provider: provider,
            p_phase: phase,
            p_status: status,
            p_message: message,
          })
          .then(
            () => {},
            () => {},
          )
    : null

  // Emit a start + result event per provider so the dashboard renders a live log.
  const providers: Record<string, ProviderSyncEntry> = {}
  try {
    await Promise.all(
      keys.map(async (k) => {
        const label = PROVIDER_LABEL[k] ?? k
        if (emit) await emit("start", k, null, `Syncing ${product} → ${label}…`)
        const entry = classifyProvider(await runners[k]())
        providers[k] = entry
        if (emit) {
          const phase = entry.status === "failed" ? "failed" : entry.status === "skipped" ? "skipped" : "ok"
          await emit(phase, k, entry.status, providerSyncMessage(label, product, entry))
        }
      }),
    )
  } catch (e: any) {
    // A throw out of the fan-out used to skip the terminal write entirely, leaving the row
    // `syncing` forever. Record the failure, then rethrow so the caller still sees the error.
    const reason = `sync aborted: ${e?.message ?? String(e)}`
    for (const k of keys) {
      if (!providers[k] || providers[k].status === "syncing") {
        providers[k] = { status: "failed", error: reason, reason }
      }
    }
    await supabase.rpc("tenant_products_set_sync_state", {
      p_id: productId,
      p_status: "failed",
      p_state: providers,
    })
    if (emit) await emit("run_done", null, "failed", `${product}: ${reason}`)
    throw e
  }

  // READ BACK before claiming `synced`. A provider helper reporting ok only proves the WRITE was
  // accepted by the client we hold; it does not prove the object is retrievable afterwards.
  // Measured on cappy + reels-downloader 2026-10-06: all 7 products carried
  // `sync_state.stripe.status='synced'` and `sync_status='synced'` while every `stripe_product_id`
  // was unreadable with the tenant's connected live key. The flag recorded what we believed.
  // CHAIN.3/A5 of /idea-paycraft already warned about exactly this; the readback is what makes the
  // flag mean something.
  if (providers.stripe?.status === "synced") {
    const verdict = await verifyStripeProduct(supabase, opts)
    if (verdict) providers.stripe = verdict
  }

  const values = Object.values(providers)
  const status: ProductSyncSummary["status"] = values.some((v) => v.status === "failed")
    ? "failed"
    : values.some((v) => v.status === "draft" || v.status === "syncing")
      ? "partial"
      : "synced"

  await supabase.rpc("tenant_products_set_sync_state", {
    p_id: productId,
    p_status: status,
    p_state: providers,
  })

  if (emit) await emit("run_done", null, status, `${product}: ${status}`)

  return { status, providers }
}

/**
 * Post-write readback for Stripe: resolve the product id we just wrote and retrieve it with the
 * tenant's connected client. Returns a replacement entry when the readback DISPROVES success, or
 * `null` to leave the reported `synced` standing.
 *
 * The probe mirrors `detectProductsMissingAtProvider` in `./drift-detectors` deliberately — same
 * `products.retrieve` + inactive check, so the sync path and the drift path cannot disagree about
 * what "present at Stripe" means. Unlike that one it keeps the error MESSAGE: a bare
 * `catch {}` collapses "deleted", "wrong account" and "revoked key" into one unreadable, which is
 * what made the cappy/reels failure undiagnosable from the drift output alone.
 */
async function verifyStripeProduct(
  supabase: ReturnType<typeof createClient>,
  opts: SyncOptions,
): Promise<ProviderSyncEntry | null> {
  try {
    const { data } = await supabase
      .from("tenant_products")
      .select("stripe_product_id")
      .eq("id", opts.productId)
      .maybeSingle()
    const id = data?.stripe_product_id ?? opts.existingStripeProductId
    if (!id) {
      const reason = "stripe reported synced but no stripe_product_id was recorded"
      return { status: "failed", error: reason, reason }
    }
    // Pass the caller's client: the sync above authenticated with it, so the readback must too.
    // Without it the lookup falls back to the cookie session, which an API/MCP call does not have,
    // runs as anon, and reports "No Stripe live credentials" for a tenant that is billing fine
    // (reels-downloader via MCP, 2026-11-06).
    const stripe = await getConnectedStripeClient(opts.tenantId, "live", supabase)
    if (!stripe) return null // no live client resolvable here — the live-readiness gate owns that
    const remote = await stripe.products.retrieve(id)
    if (!remote || remote.active === false) {
      const reason = `stripe_product_id=${id} is inactive at Stripe immediately after sync`
      return { status: "failed", error: reason, reason }
    }
    return null
  } catch (e: any) {
    const reason = `stripe readback failed after sync: ${e?.message ?? String(e)}`
    return { status: "failed", error: reason, reason }
  }
}
