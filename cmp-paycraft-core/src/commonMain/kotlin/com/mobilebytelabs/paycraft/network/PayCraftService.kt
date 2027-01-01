package com.mobilebytelabs.paycraft.network

import com.mobilebytelabs.paycraft.PayCraft
import com.mobilebytelabs.paycraft.PayCraftSdkVersion
import com.mobilebytelabs.paycraft.contract.PayCraftContract
import com.mobilebytelabs.paycraft.core.identity.IdentityTokenClient
import com.mobilebytelabs.paycraft.core.identity.VerifyOutcome
import com.mobilebytelabs.paycraft.debug.PayCraftLogger
import com.mobilebytelabs.paycraft.model.Entitlement
import com.mobilebytelabs.paycraft.model.OAuthProvider
import com.mobilebytelabs.paycraft.model.SubscriptionActionResult
import com.mobilebytelabs.paycraft.model.SubscriptionState
import com.mobilebytelabs.paycraft.platform.PlatformInfo
import io.github.jan.supabase.SupabaseClient
import io.github.jan.supabase.postgrest.postgrest
import io.github.jan.supabase.postgrest.rpc
import io.ktor.client.HttpClient
import io.ktor.client.call.body
import io.ktor.client.plugins.contentnegotiation.ContentNegotiation
import io.ktor.client.request.header
import io.ktor.client.request.post
import io.ktor.client.request.setBody
import io.ktor.client.statement.HttpResponse
import io.ktor.client.statement.bodyAsText
import io.ktor.http.ContentType
import io.ktor.http.contentType
import io.ktor.http.isSuccess
import io.ktor.serialization.kotlinx.json.json
import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.boolean
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import kotlin.time.ExperimentalTime
import kotlin.time.Instant

@Serializable
data class SubscriptionDto(
    val id: String? = null,
    val email: String,
    val provider: String? = null,
    val plan: String? = null,
    val status: String? = null,
    @SerialName("current_period_end")
    val currentPeriodEnd: String? = null,
    @SerialName("cancel_at_period_end")
    val cancelAtPeriodEnd: Boolean? = null,
    @SerialName("trial_start")
    val trialStart: String? = null,
    @SerialName("trial_end")
    val trialEnd: String? = null,
)

/**
 * An OPEN billing issue for this device's account — `get_billing_issue` (migration 233). Present only while a
 * renewal charge is failing and the provider is still retrying; gone once a retry pays or the subscription ends.
 */
@Serializable
data class BillingIssueDto(
    val provider: String? = null,
    val plan: String? = null,
    @SerialName("hosted_invoice_url")
    val hostedInvoiceUrl: String? = null,
    @SerialName("first_failed_at")
    val firstFailedAt: String? = null,
    @SerialName("resolve_by")
    val resolveBy: String? = null,
    @SerialName("failure_count")
    val failureCount: Int? = null,
)

/**
 * Server-authoritative reconciled entitlement record (Phase 2 reconciliation engine output),
 * keyed by the STABLE app-user-id (D5) — NOT the store account. This is what the Store5
 * cache's [com.mobilebytelabs.paycraft.persistence.EntitlementCache] fetches through and what
 * cross-platform restore reconciles to (one canonical record shared across iOS/Android/web).
 *
 * Timestamps are epoch-millis here (as the `get_entitlements` RPC INTEGER
 * columns carry them); they are converted to the canonical model's ISO-8601 strings by
 * [toEntitlement].
 */
@Serializable
data class EntitlementDto(
    @SerialName("app_user_id")
    val appUserId: String,
    val provider: String,
    @SerialName("product_id")
    val productId: String,
    // trial | active | active_non_renewing | in_grace_period | on_billing_retry | paused |
    // expired | cancelled | refunded | pending
    @SerialName("canonical_state")
    val canonicalState: String,
    @SerialName("expires_at")
    val expiresAt: Long? = null,
    @SerialName("in_grace_until")
    val inGraceUntil: Long? = null,
    @SerialName("will_renew")
    val willRenew: Boolean = true,
    @SerialName("is_sandbox")
    val isSandbox: Boolean = false,
    @SerialName("subscription_id")
    val subscriptionId: String? = null,
    @SerialName("latest_event_ts")
    val latestEventTs: Long = 0L,
)

// ─── Device-binding result types ─────────────────────────────────────────────

data class RegisterDeviceResult(
    val deviceToken: String,
    val conflict: Boolean,
    val conflictingDeviceName: String?,
    val conflictingLastSeen: String?,
    /** On a conflict (server 178+): the devices holding the account's seats, newest first. */
    val activeDevices: List<ActiveDevice> = emptyList(),
    /** How many devices one subscription may have active at once (server 178+; 1 before). */
    val maxDevices: Int = 1,
)

/**
 * One device holding a seat of the subscription. [ref] names it for [PayCraftService.transferToDevice]'s
 * `replaceDevice` — it is the registration id, never the device's token.
 */
data class ActiveDevice(
    val ref: String,
    val name: String?,
    val platform: String,
    val lastSeen: String?,
    /** True for the device asking ([PayCraftService.activeDevices] only). */
    val thisDevice: Boolean = false,
    /** The subscription's seat count, reported with each row ([PayCraftService.activeDevices] only). */
    val maxDevices: Int = 1,
)

/**
 * [boundEmail] is the identity the device token was registered for (server 177+; null from older
 * servers). A token answers for THAT identity, not whoever is signed in now — see [isBoundTo].
 */
data class PremiumCheckResult(val isPremium: Boolean, val tokenValid: Boolean, val boundEmail: String? = null) {
    /** False when the token belongs to another account, so its answer is not this user's. */
    fun isBoundTo(email: String): Boolean = boundEmail == null || boundEmail.equals(email.trim(), ignoreCase = true)
}

// ─── Interface ────────────────────────────────────────────────────────────────

interface PayCraftService {
    // Server-token-based RPCs (Migration 013 — token replaces email in all queries)
    suspend fun isPremium(serverToken: String): Boolean
    suspend fun getSubscription(serverToken: String): SubscriptionDto?

    /**
     * The open billing issue for this device's account, or null. Asked only when the device is NOT premium, so a
     * failed renewal renders as [com.mobilebytelabs.paycraft.model.BillingState.BillingIssue] instead of Free.
     */
    suspend fun getBillingIssue(serverToken: String): BillingIssueDto? = null

    /**
     * Server-derived trial eligibility (Migration 026 — TR-006).
     *
     * Returns `true` iff the email bound to [serverToken] has no historical
     * subscription row with `trial_end IS NOT NULL`. Once a trial is recorded,
     * no second trial is possible. Returns `true` for an unregistered token
     * (treat as new user — adopt-flow may call before login completes).
     *
     * Network failures return `false` (conservative — better to suppress a
     * trial CTA than to wrongly offer one to a user who's already trialed).
     */
    suspend fun isTrialEligible(serverToken: String): Boolean

    // Device registration (entry point — still requires email)
    suspend fun registerDevice(
        email: String,
        platform: String,
        deviceName: String,
        deviceId: String,
        mode: String = "live",
    ): RegisterDeviceResult

    // Server-token-based device RPCs
    suspend fun checkPremiumWithDevice(serverToken: String): PremiumCheckResult

    /** One boolean for this app: does [email] already pay? See [com.mobilebytelabs.paycraft.core.BillingManager.hasActiveSubscription]. */
    suspend fun hasActiveSubscription(email: String): Boolean = false

    /**
     * Report a Play / App Store purchase the buyer cancelled or that failed on the store sheet
     * (record_store_attempt, migration 188). Neither store tells any server about these — no purchase
     * exists — so this is the only way they reach the merchant's customer list.
     */
    suspend fun recordStoreAttempt(
        provider: String,
        productId: String,
        appUserId: String,
        outcome: String,
        attemptId: String,
        reason: String? = null,
    ): Boolean = false
    suspend fun transferToDevice(serverToken: String, newDeviceToken: String): Boolean

    /**
     * Activates [newDeviceToken], signing out exactly [replaceDevice] (an [ActiveDevice.ref] of the same
     * account) to make room; null signs out the least-recently-seen devices instead (server 178+).
     */
    suspend fun transferToDevice(serverToken: String, newDeviceToken: String, replaceDevice: String?): Boolean =
        transferToDevice(serverToken, newDeviceToken)
    suspend fun revokeDevice(serverToken: String, targetToken: String): Boolean

    /** The account's active devices, this one first (server 178+; empty before or when signed out). */
    suspend fun activeDevices(serverToken: String): List<ActiveDevice> = emptyList()

    /** Signs out one of the account's devices by [ActiveDevice.ref] (server 178+). */
    suspend fun signOutDevice(serverToken: String, deviceRef: String): Boolean = false

    /**
     * Verifies a host-supplied Google or Apple ID token via the `identity-token` edge function (Gate 1)
     * — no Supabase user is created. Returns the verified email, or null if verification fails.
     */
    suspend fun verifyOAuthToken(provider: OAuthProvider, idToken: String): String?

    /**
     * Server-authoritative reconciled entitlement, keyed by the STABLE app-user-id (D5).
     *
     * This is the Store5 cache Fetcher's backing call — it hits the reconciliation engine's
     * `get_entitlements` RPC, which has already ingested every provider's notifications,
     * re-fetched the store server APIs, and reconciled to ONE canonical record. Returns null
     * when the user has no entitlement (or on network failure — the Store5 SourceOfTruth then
     * serves the offline last-known-good, AC9).
     *
     * Default is null so alternate [PayCraftService] fakes/mocks stay source-compatible.
     */
    suspend fun getEntitlements(appUserId: String): EntitlementDto? = null

    /**
     * Cancels this device's Stripe / Razorpay subscription at period end through the `subscription-cancel` edge
     * function. The server requires the device to be VERIFIED as the subscriber (migration 235) and answers
     * [SubscriptionActionResult.IdentityNotVerified] otherwise; store-billed subscriptions answer
     * [SubscriptionActionResult.ManageInStore] (stores forbid programmatic cancel).
     * Default ManageInStore so alternate [PayCraftService] fakes/mocks stay source-compatible.
     */
    suspend fun cancelSubscription(serverToken: String): SubscriptionActionResult =
        SubscriptionActionResult.ManageInStore(null)

    /** Moves this device's subscription to [sku] through `subscription-change` (same verified-device rule). */
    suspend fun changePlan(serverToken: String, sku: String): SubscriptionActionResult =
        SubscriptionActionResult.ManageInStore(null)

    /** The legacy anon `cancel_subscription` RPC — a server no-op since migration 238. Always false. */
    @Deprecated(
        "Server no-op since migration 238; use cancelSubscription(serverToken)",
        level = DeprecationLevel.WARNING,
    )
    suspend fun cancelSubscription(provider: String, subscriptionId: String): Boolean = false

    /**
     * Consumable balance for one sku — the server's `SUM(delta)` over the append-only ledger.
     *
     * Server-authoritative by construction: there is deliberately no local increment path, because
     * a client-writable balance is forgeable currency (REQUIREMENTS.md AR-013).
     *
     * Default 0 so alternate [PayCraftService] fakes stay source-compatible, and because 0 is the
     * safe reading of "unknown" — it withholds a spend rather than granting one.
     */
    suspend fun balanceOf(serverToken: String, sku: String): Int = 0

    /**
     * Whether this device's owner already owns the one-time product [sku].
     *
     * Distinct from [isPremium], which answers a SUBSCRIPTION question. A store needs the narrower
     * one so it stops selling something already bought.
     *
     * Default false so alternate [PayCraftService] fakes stay source-compatible, and because false
     * is the safe reading of "unknown" — it offers the product for sale rather than unlocking
     * content nobody paid for.
     */
    suspend fun owns(serverToken: String, sku: String): Boolean = false

    /**
     * Spend [quantity] of [sku], atomically.
     *
     * [idempotencyKey] is REQUIRED and has no default (AR-011). A client retrying after a network
     * timeout must present the SAME key so the server recognises the replay and returns the
     * original balance; a generated-per-call key makes every retry a fresh charge, which is the
     * precise failure the key exists to prevent.
     *
     * @return the new balance, or null when the server rejected it — insufficient funds is the
     *   expected case and is NOT an exception (AR-012): a shopper short on coins is normal.
     */
    suspend fun spendBalance(serverToken: String, sku: String, quantity: Int, idempotencyKey: String): Int? = null

    /**
     * Credit an in-app ACTIVITY earn; null when unreachable, or when the sku has no server-side
     * `daily_earn_cap` (activity earning is opt-in per sku, because enabling it is what lets a
     * modified client mint up to that ceiling).
     */
    suspend fun earnBalance(serverToken: String, sku: String, quantity: Int, eventId: String): Int? = null

    /**
     * Register a completed **Google Play** purchase server-side (Payments-policy native lane).
     *
     * POSTs to the `register-play-purchase` edge function, which (1) re-fetches truth from the Play
     * Developer API (`purchases.subscriptionsv2.get`), (2) rejects a purchaseToken already bound to a
     * different user (replay), and (3) reconciles ONE canonical entitlement via the E2 engine. The
     * reconciled [EntitlementDto] is returned so the client can reflect premium immediately.
     *
     * @param purchaseToken the Play `Purchase.purchaseToken` (stable across renewals).
     * @param productId the Play subscription product id that was purchased.
     * @param appUserId the STABLE app-user-id the entitlement is keyed on (email or device id).
     * @param packageName the buying app's package (`Purchase.packageName`) — keys the Play re-fetch.
     * @return the reconciled entitlement, or null on failure. Default null keeps fakes/mocks
     *   source-compatible.
     */
    suspend fun registerPlayPurchase(
        purchaseToken: String,
        productId: String,
        appUserId: String,
        packageName: String,
    ): EntitlementDto? = null

    /**
     * [registerPlayPurchase] for a known purchase attempt: [attemptId] rides in the body so the server maps this
     * purchase token to the attempt (paycraft-attempt-observability D5). The default ignores it, so a fake that
     * implements only the four-argument form keeps working.
     */
    suspend fun registerPlayPurchase(
        purchaseToken: String,
        productId: String,
        appUserId: String,
        packageName: String,
        attemptId: String?,
    ): EntitlementDto? = registerPlayPurchase(purchaseToken, productId, appUserId, packageName)

    /**
     * [registerPlayPurchase] naming the Play product type: `"subs"` (subscription) or `"inapp"` (a one-time
     * managed product — a timed access pass or a store lifetime unlock). The default ignores [productType], so a
     * fake that implements only the shorter forms keeps working.
     */
    suspend fun registerPlayPurchase(
        purchaseToken: String,
        productId: String,
        appUserId: String,
        packageName: String,
        attemptId: String?,
        productType: String,
    ): EntitlementDto? = registerPlayPurchase(purchaseToken, productId, appUserId, packageName, attemptId)

    /**
     * Register a completed **StoreKit** purchase server-side — the Apple mirror of
     * [registerPlayPurchase].
     *
     * POSTs the signed transaction to the `register-appstore` edge function, which (1) verifies the
     * JWS against Apple's pinned root, (2) rejects an originalTransactionId already bound to a
     * different user (receipt sharing), (3) re-fetches authoritative status from the App Store
     * Server API, and (4) reconciles ONE canonical entitlement.
     *
     * WHY: without this, an iOS buyer's unlock depended on Apple's ASSN-V2 webhook landing before
     * the client's own reconcile read — a race the client usually wins, so the paywall reappeared
     * immediately after a successful payment. ASSN-V2 remains the authoritative async channel for
     * renewals and refunds; both converge on the same record.
     *
     * @param signedTransaction the StoreKit2 `VerificationResult.jwsRepresentation`.
     * @param appUserId the STABLE app-user-id the entitlement is keyed on (email or device id).
     * @param productId the App Store product id that was purchased (a hint only — Apple is truth).
     * @return the reconciled entitlement, or null on failure. Default null keeps fakes/mocks
     *   source-compatible.
     */
    suspend fun registerAppStorePurchase(
        signedTransaction: String,
        appUserId: String,
        productId: String,
    ): EntitlementDto? = null

    /**
     * [registerAppStorePurchase] for a known purchase attempt. The App Store's receipt has no free field for it
     * (`appAccountToken` is the user), so the server maps `original_transaction_id → attempt` from this body (D5).
     */
    suspend fun registerAppStorePurchase(
        signedTransaction: String,
        appUserId: String,
        productId: String,
        attemptId: String?,
    ): EntitlementDto? = registerAppStorePurchase(signedTransaction, appUserId, productId)
}

/** Wire shape of the `register-play-purchase` edge-function response. */
@Serializable
data class RegisterPlayPurchaseResponse(val entitlement: EntitlementDto? = null)

/** Wire shape of the `register-appstore` edge-function response. */
@Serializable
data class RegisterAppStoreResponse(val entitlement: EntitlementDto? = null)

// ─── Implementation ───────────────────────────────────────────────────────────

class PayCraftServiceImpl(private val client: SupabaseClient, private val apiKey: String? = null) : PayCraftService {

    /** Tests inject `HttpClient(MockEngine)` for the edge-function POSTs; production builds its own. */
    internal constructor(client: SupabaseClient, apiKey: String?, httpClient: HttpClient?) : this(client, apiKey) {
        httpOverride = httpClient
    }

    private var httpOverride: HttpClient? = null

    private val postgrest get() = client.postgrest

    override suspend fun isPremium(serverToken: String): Boolean = try {
        PayCraftLogger.onRpcCall("is_premium", "token=${serverToken.take(12)}...")
        val result = postgrest.rpc(
            function = "is_premium",
            parameters = buildJsonObject {
                put("p_server_token", serverToken)
                apiKey?.let { put("p_api_key", it) }
            },
        ).data
        val decoded = result.trim().toBooleanStrictOrNull() ?: false
        PayCraftLogger.onRpcResult("is_premium", decoded.toString())
        decoded
    } catch (e: Exception) {
        PayCraftLogger.onRpcError("is_premium", e.message)
        false
    }

    override suspend fun getBillingIssue(serverToken: String): BillingIssueDto? = try {
        PayCraftLogger.onRpcCall("get_billing_issue", "token=${serverToken.take(12)}...")
        val issue = postgrest.rpc(
            function = "get_billing_issue",
            parameters = buildJsonObject {
                put("p_server_token", serverToken)
                apiKey?.let { put("p_api_key", it) }
            },
        ).decodeList<BillingIssueDto>().firstOrNull()
        PayCraftLogger.onRpcResult(
            "get_billing_issue",
            if (issue !=
                null
            ) {
                "plan=${issue.plan}, resolve_by=${issue.resolveBy}"
            } else {
                "null"
            },
        )
        issue
    } catch (e: Exception) {
        // A missing RPC (server not yet on 233) or a network blip must never block the Free fallback.
        PayCraftLogger.onRpcError("get_billing_issue", e.message)
        null
    }

    override suspend fun getSubscription(serverToken: String): SubscriptionDto? = try {
        PayCraftLogger.onRpcCall("get_subscription", "token=${serverToken.take(12)}...")
        val sub = postgrest.rpc(
            function = "get_subscription",
            parameters = buildJsonObject {
                put("p_server_token", serverToken)
                apiKey?.let { put("p_api_key", it) }
            },
        ).decodeList<SubscriptionDto>().firstOrNull()
        PayCraftLogger.onRpcResult(
            "get_subscription",
            if (sub != null) "plan=${sub.plan}, status=${sub.status}" else "null",
        )
        sub
    } catch (e: Exception) {
        PayCraftLogger.onRpcError("get_subscription", e.message)
        null
    }

    override suspend fun owns(serverToken: String, sku: String): Boolean = try {
        PayCraftLogger.onRpcCall("entitlement_owns", "sku=$sku")
        val result = postgrest.rpc(
            function = "entitlement_owns",
            parameters = buildJsonObject {
                // Same shape as the balance RPCs since 159/160: the subject is the SERVER's to
                // derive from the device token, never the caller's to name.
                put("p_server_token", serverToken)
                put("p_api_key", apiKey)
                put("p_sku", sku)
            },
        ).data
        val decoded = result.trim().equals("true", ignoreCase = true)
        PayCraftLogger.onRpcResult("entitlement_owns", decoded.toString())
        decoded
    } catch (e: Exception) {
        // false on failure, NEVER optimistic. Play and StoreKit can both report success for a
        // transaction that later fails verification, so ownership is only ever the server's word.
        PayCraftLogger.onRpcError("entitlement_owns", e.message)
        false
    }

    override suspend fun balanceOf(serverToken: String, sku: String): Int = try {
        PayCraftLogger.onRpcCall("entitlement_balance_get", "sku=$sku")
        val result = postgrest.rpc(
            function = "entitlement_balance_get",
            parameters = buildJsonObject {
                // NEITHER id is the caller's to supply. The tenant resolves from the publishable key
                // (resolve_tenant, the house pattern since migration 016) and the SUBJECT resolves
                // from the device token (migration 159, matching is_premium/get_subscription).
                //
                // This took p_subject_id until 159. The key ships in every client binary, so a
                // caller-supplied subject let anyone holding it read — and via spend, DRAIN —
                // another user's balance within the same tenant. It was also why this method had no
                // callers: entitlement_subject_resolve is service_role-only, so a legitimate client
                // could never learn its own subject id to pass here.
                put("p_server_token", serverToken)
                put("p_api_key", apiKey)
                put("p_sku", sku)
            },
        ).data
        val decoded = result.trim().toIntOrNull() ?: 0
        PayCraftLogger.onRpcResult("entitlement_balance_get", decoded.toString())
        decoded
    } catch (e: Exception) {
        // 0 on failure, NOT a cached optimistic value. Reporting a balance we cannot confirm
        // would let the UI offer a spend the server will refuse.
        PayCraftLogger.onRpcError("entitlement_balance_get", e.message)
        0
    }

    override suspend fun earnBalance(serverToken: String, sku: String, quantity: Int, eventId: String): Int? = try {
        PayCraftLogger.onRpcCall("entitlement_balance_earn", "sku=$sku qty=$quantity")
        val result = postgrest.rpc(
            function = "entitlement_balance_earn",
            parameters = buildJsonObject {
                // Token, not subject id — same reason as spend below. `eventId` IS the
                // idempotency key: it identifies the ACTIVITY, so a replayed sync cannot pay
                // twice. The server clamps to the tenant's daily cap, so the returned balance
                // may be lower than balance+quantity; that is the cap, not a failure.
                put("p_server_token", serverToken)
                put("p_api_key", apiKey)
                put("p_sku", sku)
                put("p_quantity", quantity)
                put("p_idempotency_key", eventId)
            },
        ).data
        val decoded = result.trim().toIntOrNull()
        PayCraftLogger.onRpcResult("entitlement_balance_earn", decoded?.toString() ?: "rejected")
        decoded
    } catch (e: Exception) {
        // Null covers unreachable AND the sku having no daily_earn_cap (the RPC raises). The
        // caller queues for replay either way, which is correct for both.
        PayCraftLogger.onError("entitlement_balance_earn", e.message ?: "earn failed")
        null
    }

    override suspend fun spendBalance(serverToken: String, sku: String, quantity: Int, idempotencyKey: String): Int? =
        try {
            PayCraftLogger.onRpcCall("entitlement_balance_spend", "sku=$sku qty=$quantity")
            val result = postgrest.rpc(
                function = "entitlement_balance_spend",
                parameters = buildJsonObject {
                    // Token, not subject id — see balanceOf above and migration 159. On a SPEND the
                    // old shape was worse than a leak: it let one holder of the publishable key
                    // drain another subject's balance.
                    put("p_server_token", serverToken)
                    put("p_api_key", apiKey)
                    put("p_sku", sku)
                    put("p_quantity", quantity)
                    put("p_idempotency_key", idempotencyKey)
                },
            ).data
            val decoded = result.trim().toIntOrNull()
            PayCraftLogger.onRpcResult("entitlement_balance_spend", decoded?.toString() ?: "rejected")
            decoded
        } catch (e: Exception) {
            // Covers BOTH a real failure and `insufficient_balance`, which the RPC raises. Null means
            // "not spent" either way; the caller must not grant the thing being paid for. Separating
            // the two would need an error-code round-trip that buys nothing here — the UI message is
            // the same ("not enough"), and treating a network error as a successful spend is the one
            // outcome that must never happen.
            PayCraftLogger.onRpcError("entitlement_balance_spend", e.message)
            null
        }

    // Kept on purpose (paycraft-device-identity-hardening 03-T4 deviation): the paywall's "already subscribed →
    // never charge twice" guard for a buyer who is not signed in. Under identity_enforcement=enforce the server
    // answers false to anonymous callers itself, so the call reveals nothing there.
    override suspend fun hasActiveSubscription(email: String): Boolean = try {
        postgrest.rpc(
            function = "has_active_subscription",
            parameters = buildJsonObject {
                put("p_email", email)
                put("p_api_key", apiKey)
            },
        ).data.trim().toBooleanStrictOrNull() ?: false
    } catch (e: Exception) {
        PayCraftLogger.onRpcError("has_active_subscription", e.message)
        false
    }

    override suspend fun recordStoreAttempt(
        provider: String,
        productId: String,
        appUserId: String,
        outcome: String,
        attemptId: String,
        reason: String?,
    ): Boolean = try {
        postgrest.rpc(
            function = "record_store_attempt",
            parameters = buildJsonObject {
                put("p_api_key", apiKey)
                put("p_app_user_id", appUserId)
                put("p_provider", provider)
                put("p_product_id", productId)
                put("p_outcome", outcome)
                put("p_attempt_id", attemptId)
                // Migration 201's overload; omitted when there is no reason so 188's 6-arg function still matches.
                if (reason != null) put("p_reason", reason)
            },
        ).data.trim().toBooleanStrictOrNull() ?: false
    } catch (e: Exception) {
        PayCraftLogger.onRpcError("record_store_attempt", e.message)
        false
    }

    override suspend fun isTrialEligible(serverToken: String): Boolean = try {
        PayCraftLogger.onRpcCall("is_trial_eligible", "token=${serverToken.take(12)}...")
        val result = postgrest.rpc(
            function = "is_trial_eligible",
            parameters = buildJsonObject {
                put("p_server_token", serverToken)
                apiKey?.let { put("p_api_key", it) }
            },
        ).data
        val decoded = result.trim().toBooleanStrictOrNull() ?: false
        PayCraftLogger.onRpcResult("is_trial_eligible", decoded.toString())
        decoded
    } catch (e: Exception) {
        PayCraftLogger.onRpcError("is_trial_eligible", e.message)
        false
    }

    override suspend fun registerDevice(
        email: String,
        platform: String,
        deviceName: String,
        deviceId: String,
        mode: String,
    ): RegisterDeviceResult {
        PayCraftLogger.onRpcCall(
            "register_device",
            "email=***, platform=$platform, device=$deviceName, mode=$mode",
        )
        val r = postgrest.rpc(
            function = "register_device",
            parameters = PayCraftContract.registerDeviceParams(email, platform, deviceName, deviceId, mode, apiKey),
        ).decodeAs<JsonObject>()
        val result = PayCraftContract.parseRegister(r) ?: error("register_device returned no server_token")
        PayCraftLogger.onRpcResult(
            "register_device",
            "token=${result.deviceToken.take(
                20,
            )}, conflict=${result.conflict}, conflictDevice=${result.conflictingDeviceName}",
        )
        return result
    }

    override suspend fun checkPremiumWithDevice(serverToken: String): PremiumCheckResult {
        PayCraftLogger.onRpcCall("check_premium_with_device", "token=${serverToken.take(12)}...")
        val r = postgrest.rpc(
            function = "check_premium_with_device",
            parameters = PayCraftContract.tokenParams(serverToken, apiKey),
        ).decodeAs<JsonObject>()
        val result = PayCraftContract.parsePremium(r)
        PayCraftLogger.onRpcResult(
            "check_premium_with_device",
            "isPremium=${result.isPremium}, tokenValid=${result.tokenValid}",
        )
        return result
    }

    override suspend fun transferToDevice(serverToken: String, newDeviceToken: String): Boolean =
        transferToDevice(serverToken, newDeviceToken, null)

    override suspend fun transferToDevice(
        serverToken: String,
        newDeviceToken: String,
        replaceDevice: String?,
    ): Boolean {
        PayCraftLogger.onRpcCall(
            "transfer_to_device",
            "token=${serverToken.take(12)}..., newToken=${newDeviceToken.take(12)}..., replace=$replaceDevice",
        )
        val r = postgrest.rpc(
            function = "transfer_to_device",
            parameters = PayCraftContract.transferParams(serverToken, newDeviceToken, apiKey, replaceDevice),
        ).decodeAs<JsonObject>()
        val transferred = PayCraftContract.parseTransferred(r)
        PayCraftLogger.onRpcResult("transfer_to_device", "transferred=$transferred, raw=$r")
        return transferred
    }

    override suspend fun revokeDevice(serverToken: String, targetToken: String): Boolean {
        PayCraftLogger.onRpcCall("revoke_device", "token=${serverToken.take(12)}...")
        val r = postgrest.rpc(
            function = "revoke_device",
            parameters = buildJsonObject {
                put("p_server_token", serverToken)
                put("p_target_token", targetToken)
                apiKey?.let { put("p_api_key", it) }
            },
        ).decodeAs<JsonObject>()
        return r["revoked"]?.jsonPrimitive?.boolean ?: false
    }

    override suspend fun activeDevices(serverToken: String): List<ActiveDevice> {
        PayCraftLogger.onRpcCall("get_active_devices", "token=${serverToken.take(12)}...")
        val r = postgrest.rpc(
            function = "get_active_devices",
            parameters = PayCraftContract.tokenParams(serverToken, apiKey),
        ).decodeAs<JsonArray>()
        return PayCraftContract.parseDevices(r)
    }

    override suspend fun signOutDevice(serverToken: String, deviceRef: String): Boolean {
        PayCraftLogger.onRpcCall("sign_out_device", "token=${serverToken.take(12)}..., ref=$deviceRef")
        val r = postgrest.rpc(
            function = "sign_out_device",
            parameters = PayCraftContract.signOutDeviceParams(serverToken, deviceRef, apiKey),
        ).decodeAs<JsonObject>()
        return PayCraftContract.parseSignedOut(r)
    }

    override suspend fun verifyOAuthToken(provider: OAuthProvider, idToken: String): String? {
        PayCraftLogger.onRpcCall("verifyOAuthToken", provider.name)
        // A host-supplied token carries a nonce we never saw, so none is sent (the server then skips it).
        val outcome = IdentityTokenClient(http, PayCraft.backend, apiKey).verify(provider, idToken, nonce = null)
        val email = (outcome as? VerifyOutcome.Verified)?.email
        PayCraftLogger.onRpcResult("verifyOAuthToken", "email=${email ?: "null"} ($outcome)")
        return email
    }

    override suspend fun getEntitlements(appUserId: String): EntitlementDto? = try {
        PayCraftLogger.onRpcCall("get_entitlements", "appUserId=${appUserId.take(12)}...")
        val dto = postgrest.rpc(
            function = "get_entitlements",
            parameters = buildJsonObject {
                put("p_app_user_id", appUserId)
                apiKey?.let { put("p_api_key", it) }
            },
        ).decodeList<EntitlementDto>().firstOrNull()
        PayCraftLogger.onRpcResult(
            "get_entitlements",
            if (dto != null) "state=${dto.canonicalState}, provider=${dto.provider}" else "null",
        )
        dto
    } catch (e: Exception) {
        // Deliberately RETHROW: the Store5 Fetcher must observe the network failure so its
        // SourceOfTruth serves the offline last-known-good (AC9). Swallowing to null here would
        // masquerade "offline" as "no entitlement" and wrongly revoke premium.
        PayCraftLogger.onRpcError("get_entitlements", e.message)
        throw e
    }

    override suspend fun cancelSubscription(serverToken: String): SubscriptionActionResult =
        subscriptionAction(PayCraftContract::subscriptionCancelUrl, buildJsonObject { put("token", serverToken) })

    override suspend fun changePlan(serverToken: String, sku: String): SubscriptionActionResult = subscriptionAction(
        PayCraftContract::subscriptionChangeUrl,
        buildJsonObject {
            put("token", serverToken)
            put("plan", sku)
        },
    )

    // Kept (always false, no network) so 3.0.x callers stay binary compatible; the RPC is a server no-op since 238.
    @Deprecated(
        "Server no-op since migration 238; use cancelSubscription(serverToken)",
        level = DeprecationLevel.WARNING,
    )
    override suspend fun cancelSubscription(provider: String, subscriptionId: String): Boolean = false

    /** POSTs [body] to the edge function at [url] and maps the answer; never throws. */
    private suspend fun subscriptionAction(
        url: (String, String) -> String,
        body: JsonObject,
    ): SubscriptionActionResult = try {
        val key = apiKey ?: return SubscriptionActionResult.Failed("PayCraft.initialize(apiKey) not called")
        val backend = PayCraft.backend
        val target = url(backend.supabaseUrl, key)
        PayCraftLogger.onRpcCall("subscription_action", target.substringAfterLast('/').substringBefore('?'))
        val response = http.post(target) {
            PayCraftContract.headers(
                anonKey = backend.supabaseAnonKey,
                platform = runCatching { PlatformInfo.platform.lowercase() }.getOrDefault(""),
                mode = PayCraft.modeWire(),
                json = true,
            ).forEach { (name, value) -> header(name, value) }
            setBody(body.toString())
        }
        val result = PayCraftContract.decodeSubscriptionAction(response.status.value, response.bodyAsText())
        PayCraftLogger.onRpcResult("subscription_action", result.toString())
        result
    } catch (e: Exception) {
        PayCraftLogger.onRpcError("subscription_action", e.message)
        SubscriptionActionResult.Failed(e.message ?: "network")
    }

    /** Ktor client for edge-function POSTs (config/RPC use postgrest; edge functions are plain HTTP). */
    private val http: HttpClient by lazy {
        httpOverride ?: HttpClient {
            install(ContentNegotiation) {
                json(
                    Json {
                        ignoreUnknownKeys = true
                        explicitNulls = false
                        isLenient = true
                    },
                )
            }
        }
    }

    override suspend fun registerPlayPurchase(
        purchaseToken: String,
        productId: String,
        appUserId: String,
        packageName: String,
    ): EntitlementDto? = registerPlayPurchase(purchaseToken, productId, appUserId, packageName, attemptId = null)

    override suspend fun registerPlayPurchase(
        purchaseToken: String,
        productId: String,
        appUserId: String,
        packageName: String,
        attemptId: String?,
    ): EntitlementDto? = registerPlayPurchase(purchaseToken, productId, appUserId, packageName, attemptId, "subs")

    override suspend fun registerPlayPurchase(
        purchaseToken: String,
        productId: String,
        appUserId: String,
        packageName: String,
        attemptId: String?,
        productType: String,
    ): EntitlementDto? = try {
        val backend = PayCraft.backend
        val url = "${backend.supabaseUrl}/functions/v1/register-play-purchase"
        PayCraftLogger.onRpcCall("register_play_purchase", "product=$productId, token=${purchaseToken.take(12)}...")
        val response: HttpResponse = http.post(url) {
            header("Authorization", "Bearer ${backend.supabaseAnonKey}")
            header("apikey", backend.supabaseAnonKey)
            header(PayCraftContract.SDK_HEADER, PayCraftSdkVersion.VALUE)
            contentType(ContentType.Application.Json)
            setBody(
                PayCraftContract.registerPlayPurchaseBody(
                    purchaseToken = purchaseToken,
                    productId = productId,
                    appUserId = appUserId,
                    packageName = packageName,
                    apiKey = apiKey,
                    attemptId = attemptId,
                    productType = productType,
                ),
            )
        }
        if (!response.status.isSuccess()) {
            PayCraftLogger.onRpcError(
                "register_play_purchase",
                "HTTP ${response.status.value}: ${response.body<String>()}",
            )
            return null
        }
        val decoded: RegisterPlayPurchaseResponse = response.body()
        PayCraftLogger.onRpcResult(
            "register_play_purchase",
            "state=${decoded.entitlement?.canonicalState ?: "null"}",
        )
        decoded.entitlement
    } catch (e: Exception) {
        PayCraftLogger.onRpcError("register_play_purchase", e.message)
        null
    }

    override suspend fun registerAppStorePurchase(
        signedTransaction: String,
        appUserId: String,
        productId: String,
    ): EntitlementDto? = registerAppStorePurchase(signedTransaction, appUserId, productId, attemptId = null)

    override suspend fun registerAppStorePurchase(
        signedTransaction: String,
        appUserId: String,
        productId: String,
        attemptId: String?,
    ): EntitlementDto? = try {
        val backend = PayCraft.backend
        val url = "${backend.supabaseUrl}/functions/v1/register-appstore"
        PayCraftLogger.onRpcCall("register_appstore", "product=$productId")
        val response: HttpResponse = http.post(url) {
            header("Authorization", "Bearer ${backend.supabaseAnonKey}")
            header("apikey", backend.supabaseAnonKey)
            header(PayCraftContract.SDK_HEADER, PayCraftSdkVersion.VALUE)
            contentType(ContentType.Application.Json)
            setBody(
                PayCraftContract.registerAppStoreBody(
                    signedTransaction = signedTransaction,
                    appUserId = appUserId,
                    productId = productId,
                    apiKey = apiKey,
                    attemptId = attemptId,
                ),
            )
        }
        if (!response.status.isSuccess()) {
            PayCraftLogger.onRpcError(
                "register_appstore",
                "HTTP ${response.status.value}: ${response.body<String>()}",
            )
            return null
        }
        val decoded: RegisterAppStoreResponse = response.body()
        PayCraftLogger.onRpcResult(
            "register_appstore",
            "state=${decoded.entitlement?.canonicalState ?: "null"}",
        )
        decoded.entitlement
    } catch (e: Exception) {
        PayCraftLogger.onRpcError("register_appstore", e.message)
        null
    }
}

// ─── DTO → canonical domain mapper ────────────────────────────────────────────

/**
 * Map the epoch-millis wire [EntitlementDto] onto the canonical ISO-8601
 * [com.mobilebytelabs.paycraft.model.Entitlement] the SDK gates on. The DTO's
 * `canonical_state` string is normalized through [canonicalStateOf] so the grace = active /
 * retry = inactive rule (D6) has exactly one owner.
 */
@OptIn(ExperimentalTime::class)
fun EntitlementDto.toEntitlement(): Entitlement = Entitlement(
    userId = appUserId,
    provider = provider,
    product = productId,
    canonicalState = canonicalStateOf(canonicalState),
    expiresAt = expiresAt?.let { Instant.fromEpochMilliseconds(it).toString() },
    willRenew = willRenew,
    inGraceUntil = inGraceUntil?.let { Instant.fromEpochMilliseconds(it).toString() },
    isSandbox = isSandbox,
    subscriptionId = subscriptionId,
    latestEventTs = latestEventTs,
)

/** Single normalization point provider-string → canonical [SubscriptionState] (D6). */
fun canonicalStateOf(raw: String): SubscriptionState = when (raw.lowercase()) {
    "trial", "trialing" -> SubscriptionState.Trial
    "active" -> SubscriptionState.Active
    "active_non_renewing", "non_renewing" -> SubscriptionState.ActiveNonRenewing
    "in_grace_period", "grace" -> SubscriptionState.InGracePeriod
    "on_billing_retry", "on_hold", "billing_retry" -> SubscriptionState.OnBillingRetry
    "paused" -> SubscriptionState.Paused
    "expired" -> SubscriptionState.Expired
    "cancelled", "canceled" -> SubscriptionState.Cancelled
    "refunded" -> SubscriptionState.Refunded
    else -> SubscriptionState.Pending
}
