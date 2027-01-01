package com.mobilebytelabs.paycraft.core

import com.mobilebytelabs.paycraft.billing.NativeBillingClient
import com.mobilebytelabs.paycraft.debug.PayCraftLogger
import com.mobilebytelabs.paycraft.model.Entitlement
import com.mobilebytelabs.paycraft.model.SubscriptionActionResult
import com.mobilebytelabs.paycraft.network.PayCraftService
import com.mobilebytelabs.paycraft.persistence.EntitlementCache
import com.mobilebytelabs.paycraft.persistence.EntitlementKey
import com.mobilebytelabs.paycraft.platform.DeviceTokenStore
import kotlinx.coroutines.flow.Flow
import org.mobilenativefoundation.store.store5.StoreReadRequest
import org.mobilenativefoundation.store.store5.StoreReadResponse
import org.mobilenativefoundation.store.store5.impl.extensions.fresh

/** Native providers cancel via a store deep-link; every other provider is a PSP API cancel (D7). */
private val NATIVE_STORE_PROVIDERS = setOf("app_store", "apple", "play", "google")

/**
 * Orchestrates entitlement reads + restore/cancel over the Store5 [EntitlementCache], the native
 * store client, and the PSP-API cancel path (D7/D8, AC5/AC6/AC9).
 *
 * Reads (S5-DUAL — RULE-IMPLEMENT-STORE5-001): [stream] is the offline-tolerant cached read that
 * gating binds to; [streamFresh] is the forced-revalidate sibling used on foreground/purchase so
 * cold-start gating can never wedge on permanently-stale cache (S5-5).
 */
class EntitlementRepository(
    private val cache: EntitlementCache,
    private val native: NativeBillingClient,
    private val service: PayCraftService,
    /** Which store grant endpoint a recovered purchase goes to; injectable so restore is testable. */
    private val platform: () -> String = ::currentPlatform,
) {
    /** Cached read — serves the offline last-known-good from the SoT (refresh = false). */
    fun stream(appUserId: String): Flow<StoreReadResponse<Entitlement>> =
        cache.store.stream(StoreReadRequest.cached(EntitlementKey(appUserId), refresh = false))

    /** Forced-revalidate sibling — emits cache then reconciles from the server (refresh = true). */
    fun streamFresh(appUserId: String): Flow<StoreReadResponse<Entitlement>> =
        cache.store.stream(StoreReadRequest.cached(EntitlementKey(appUserId), refresh = true))

    /**
     * Cross-platform restore keyed by the STABLE app-user-id, NOT the store account (AC5).
     *
     * 1. [NativeBillingClient.sync] re-links store receipts to the signed-in store account
     *    (StoreKit `AppStore.sync()` / Play `queryPurchasesAsync()`).
     * 2. [NativeBillingClient.restore] surfaces the recovered native purchases, and each is
     *    re-bound to [appUserId] server-side ([relinkStorePurchases]). This is what makes a store-only
     *    buyer survive a reinstall: their anonymous device id changed, the store account did not, and
     *    the server only learns the new id when the store's purchase is presented under it.
     * 3. `store.fresh(appUserId)` forces one server reconcile → the ONE canonical record, so a
     *    subscription bought on platform A becomes active on platform B (different store account,
     *    same app-user-id).
     */

    /**
     * Re-present every purchase the store currently holds to the server under [appUserId] — no store
     * restore prompt, just the store's own cached list (Play `queryPurchasesAsync`, StoreKit current
     * entitlements). The server re-fetches truth from the store for each, so this both binds them to
     * this identity and refreshes renewals / cancellations a missed store notification never told us.
     *
     * @return how many purchases the server bound.
     */
    suspend fun syncHeldPurchases(appUserId: String): Int =
        service.relinkStorePurchases(native.queryPurchases(), appUserId, platform())

    /**
     * The server's entitlement for [appUserId], read from the NETWORK (written through to the cache).
     * Not [streamFresh]: that emits the cached value FIRST, so a caller taking its first emission
     * reads a stale period instead of the renewal the server already holds. Throws when the server
     * has none or is unreachable — the two are indistinguishable at this layer (`getEntitlements`
     * answers null for both), so a caller must not treat a throw as "offline, keep premium".
     */
    suspend fun fresh(appUserId: String): Entitlement = cache.store.fresh(EntitlementKey(appUserId))

    suspend fun restore(appUserId: String): Entitlement {
        native.sync()
        service.relinkStorePurchases(native.restore(), appUserId, platform())
        return cache.store.fresh(EntitlementKey(appUserId))
    }

    /**
     * Per-provider cancel/manage dispatch (AC6):
     *  - native store (`app_store`/`play`) → deep-link the store subscription centre via
     *    [NativeBillingClient.manageSubscription] (programmatic cancel is forbidden by the stores);
     *  - PSP (`stripe`/`razorpay`/…) → [PayCraftService.cancelSubscription] with this device's token — the
     *    `subscription-cancel` edge function, which requires a verified device (migration 235).
     *
     * @return true when the cancel/manage action was dispatched successfully.
     */
    suspend fun manageSubscription(entitlement: Entitlement): Boolean =
        if (entitlement.provider.lowercase() in NATIVE_STORE_PROVIDERS) {
            native.manageSubscription(entitlement.product)
            true
        } else {
            // false, not a throw: this is a host UI action, and the contract above is "true when dispatched".
            val token = DeviceTokenStore.getToken()
            if (token == null) {
                PayCraftLogger.onError(
                    "manageSubscription",
                    "PSP cancel for provider=${entitlement.provider}: this device is not registered",
                )
                false
            } else {
                service.cancelSubscription(token) is SubscriptionActionResult.Done
            }
        }

    /** Alias for [manageSubscription] — the D7 "cancel" verb dispatches identically. */
    suspend fun cancel(entitlement: Entitlement): Boolean = manageSubscription(entitlement)

    /** Offline gating decision for [entitlement] at [now] — delegates to the Store5 cache (AC9). */
    fun isServableOffline(entitlement: Entitlement, now: Long): Boolean = cache.isServableOffline(entitlement, now)
}
