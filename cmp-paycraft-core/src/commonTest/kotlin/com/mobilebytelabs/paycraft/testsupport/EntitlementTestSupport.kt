package com.mobilebytelabs.paycraft.testsupport

import com.mobilebytelabs.paycraft.billing.NativeBillingClient
import com.mobilebytelabs.paycraft.billing.NativeDisplayPrice
import com.mobilebytelabs.paycraft.billing.NativePurchase
import com.mobilebytelabs.paycraft.billing.NativePurchaseResult
import com.mobilebytelabs.paycraft.model.Entitlement
import com.mobilebytelabs.paycraft.model.OAuthProvider
import com.mobilebytelabs.paycraft.model.SubscriptionActionResult
import com.mobilebytelabs.paycraft.network.BillingIssueDto
import com.mobilebytelabs.paycraft.network.EntitlementDto
import com.mobilebytelabs.paycraft.network.PayCraftService
import com.mobilebytelabs.paycraft.network.PremiumCheckResult
import com.mobilebytelabs.paycraft.network.RegisterDeviceResult
import com.mobilebytelabs.paycraft.network.SubscriptionDto
import com.mobilebytelabs.paycraft.persistence.EntitlementDao
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow

/**
 * In-memory [EntitlementDao] for hermetic canaries — a reactive SoT with no driver/persistence
 * (the settings-backed production DAO and any future one satisfy the same contract).
 */
class InMemoryEntitlementDao : EntitlementDao {
    private val flows = mutableMapOf<String, MutableStateFlow<Entitlement?>>()
    private fun flowFor(appUserId: String) = flows.getOrPut(appUserId) { MutableStateFlow(null) }

    override fun selectByUser(appUserId: String): Flow<Entitlement?> = flowFor(appUserId)
    override suspend fun upsert(entitlement: Entitlement) {
        flowFor(entitlement.userId).value = entitlement
    }
    override suspend fun deleteByUser(appUserId: String) {
        flowFor(appUserId).value = null
    }
}

/**
 * Fake [PayCraftService] whose entitlement fetch honours a [networkUp] switch: when the network
 * is down [getEntitlements] THROWS (as the real Supabase call does), so the Store5 SoT fallback
 * is exercised. [cancelledTokens] records every PSP cancel dispatch (the device token) for the cancel-dispatch test.
 */
class FakePayCraftService(
    var networkUp: Boolean = true,
    private val entitlements: MutableMap<String, EntitlementDto> = mutableMapOf(),
) : PayCraftService {

    val cancelledTokens = mutableListOf<String>()

    /** Every store-sheet attempt reported, as (provider, productId, appUserId, outcome). */
    val storeAttempts = mutableListOf<List<String>>()

    /** The purchase-attempt id each store-sheet report carried. */
    val storeAttemptIds = mutableListOf<String>()

    override suspend fun recordStoreAttempt(
        provider: String,
        productId: String,
        appUserId: String,
        outcome: String,
        attemptId: String,
        reason: String?,
    ): Boolean {
        storeAttempts += listOf(provider, productId, appUserId, outcome)
        storeAttemptReasons += reason
        storeAttemptIds += attemptId
        return true
    }

    /** The reason code sent with each store-sheet attempt (null for a cancel). */
    val storeAttemptReasons = mutableListOf<String?>()

    /** What `check_premium_with_device` answers. Since 176 the server says true for a store subscriber too. */
    var serverPremium = false

    /** Every store grant call, as (purchaseToken, appUserId) — what the server was asked to bind. */
    val registered = mutableListOf<Pair<String, String>>()

    /**
     * What the STORE says each purchase token is worth. A grant binds that entitlement to the
     * caller's appUserId — the server-side claim, modelled: the store, not the client, is truth.
     */
    val storeTruth = mutableMapOf<String, EntitlementDto>()

    fun seed(dto: EntitlementDto) {
        entitlements[dto.appUserId] = dto
    }

    private fun grant(token: String, appUserId: String): EntitlementDto? {
        registered += token to appUserId
        val bound = storeTruth[token]?.copy(appUserId = appUserId) ?: return null
        entitlements.entries.removeAll { it.value.subscriptionId == bound.subscriptionId } // moves, never copies
        entitlements[appUserId] = bound
        return bound
    }

    override suspend fun registerPlayPurchase(
        purchaseToken: String,
        productId: String,
        appUserId: String,
        packageName: String,
    ): EntitlementDto? = grant(purchaseToken, appUserId)

    override suspend fun registerAppStorePurchase(
        signedTransaction: String,
        appUserId: String,
        productId: String,
    ): EntitlementDto? = grant(signedTransaction, appUserId)

    override suspend fun getEntitlements(appUserId: String): EntitlementDto? {
        if (!networkUp) error("offline: get_entitlements unavailable")
        return entitlements[appUserId]
    }

    override suspend fun cancelSubscription(serverToken: String): SubscriptionActionResult {
        cancelledTokens += serverToken
        return SubscriptionActionResult.Done(plan = null, effective = "2026-12-31T00:00:00Z")
    }

    // ─── Unused surface for these tests — minimal deterministic stubs ─────────
    override suspend fun isPremium(serverToken: String): Boolean = false
    override suspend fun getSubscription(serverToken: String): SubscriptionDto? = null

    /** What `get_billing_issue` answers for a non-premium device (233): null = no failed renewal. */
    var billingIssue: BillingIssueDto? = null
    override suspend fun getBillingIssue(serverToken: String): BillingIssueDto? = billingIssue

    override suspend fun isTrialEligible(serverToken: String): Boolean = true
    override suspend fun registerDevice(
        email: String,
        platform: String,
        deviceName: String,
        deviceId: String,
        mode: String,
    ): RegisterDeviceResult = RegisterDeviceResult("token", false, null, null)
    override suspend fun checkPremiumWithDevice(serverToken: String): PremiumCheckResult =
        PremiumCheckResult(isPremium = serverPremium, tokenValid = true)
    override suspend fun transferToDevice(serverToken: String, newDeviceToken: String): Boolean = true
    override suspend fun revokeDevice(serverToken: String, targetToken: String): Boolean = true
    override suspend fun verifyOAuthToken(provider: OAuthProvider, idToken: String): String? = null
}

/** Spy [NativeBillingClient] recording sync/restore/manage dispatch for restore + cancel tests. */
class SpyNativeBillingClient : NativeBillingClient {
    var syncCalls = 0
    var restoreCalls = 0
    var manageCalls = 0
    var finishCalls = 0

    /** What the store returns to THIS device's store account — for restore() and queryPurchases(). */
    var storePurchases: List<NativePurchase> = emptyList()

    /** The `consumable` flag of the LAST finishPurchase call — null until one happens. */
    var lastFinishConsumable: Boolean? = null
    val manageProductIds = mutableListOf<String?>()

    override val purchaseUpdates: kotlinx.coroutines.flow.Flow<NativePurchase> =
        kotlinx.coroutines.flow.emptyFlow()

    override suspend fun purchase(
        productId: String,
        appUserId: String?,
        productType: com.mobilebytelabs.paycraft.billing.NativeProductType,
    ): NativePurchaseResult = purchaseResult

    /** What the store sheet answers — the buyer closed it, unless a test says otherwise. */
    var purchaseResult: NativePurchaseResult = NativePurchaseResult.Cancelled

    override suspend fun finishPurchase(purchase: NativePurchase, consumable: Boolean) {
        finishCalls++
        lastFinishConsumable = consumable
    }

    override suspend fun queryPurchases(): List<NativePurchase> = storePurchases
    override suspend fun sync() {
        syncCalls++
    }
    override suspend fun restore(): List<NativePurchase> {
        restoreCalls++
        return storePurchases
    }
    override suspend fun manageSubscription(productId: String?) {
        manageCalls++
        manageProductIds += productId
    }

    override suspend fun storefrontCountry(): String? = null
    override suspend fun nativeDisplayPrice(
        productId: String,
        productType: com.mobilebytelabs.paycraft.billing.NativeProductType,
    ): NativeDisplayPrice? = null
}

/** Build a wire [EntitlementDto] (epoch-millis timestamps) for tests. */
fun entitlementDto(
    appUserId: String,
    provider: String = "stripe",
    productId: String = "pro_monthly",
    canonicalState: String = "active",
    expiresAt: Long? = null,
    inGraceUntil: Long? = null,
    subscriptionId: String? = "sub_test",
    latestEventTs: Long = 1_000L,
): EntitlementDto = EntitlementDto(
    appUserId = appUserId,
    provider = provider,
    productId = productId,
    canonicalState = canonicalState,
    expiresAt = expiresAt,
    inGraceUntil = inGraceUntil,
    subscriptionId = subscriptionId,
    latestEventTs = latestEventTs,
)
