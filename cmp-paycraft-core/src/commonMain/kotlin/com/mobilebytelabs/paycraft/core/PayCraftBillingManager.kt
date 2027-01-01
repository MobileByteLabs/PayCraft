package com.mobilebytelabs.paycraft.core

import com.mobilebytelabs.paycraft.PayCraft
import com.mobilebytelabs.paycraft.analytics.PayCraftEvent
import com.mobilebytelabs.paycraft.analytics.PayCraftEventName
import com.mobilebytelabs.paycraft.analytics.PayCraftFailure
import com.mobilebytelabs.paycraft.analytics.PayCraftFailureStage
import com.mobilebytelabs.paycraft.analytics.PayCraftStep
import com.mobilebytelabs.paycraft.billing.NativeBillingClient
import com.mobilebytelabs.paycraft.billing.NativeProductType
import com.mobilebytelabs.paycraft.billing.NativePurchase
import com.mobilebytelabs.paycraft.billing.NativePurchaseResult
import com.mobilebytelabs.paycraft.debug.PayCraftLogger
import com.mobilebytelabs.paycraft.debug.payCraftScope
import com.mobilebytelabs.paycraft.model.BillingPlan
import com.mobilebytelabs.paycraft.model.BillingState
import com.mobilebytelabs.paycraft.model.OAuthProvider
import com.mobilebytelabs.paycraft.model.SubscriptionStatus
import com.mobilebytelabs.paycraft.model.TrialInfo
import com.mobilebytelabs.paycraft.model.VerificationMethod
import com.mobilebytelabs.paycraft.model.toSubscriptionStatus
import com.mobilebytelabs.paycraft.network.ActiveDevice
import com.mobilebytelabs.paycraft.network.EntitlementDto
import com.mobilebytelabs.paycraft.network.PayCraftService
import com.mobilebytelabs.paycraft.notify.ResumeNudgeTrigger
import com.mobilebytelabs.paycraft.persistence.PayCraftStore
import com.mobilebytelabs.paycraft.platform.DeviceTokenStore
import com.mobilebytelabs.paycraft.platform.PlatformInfo
import com.mobilebytelabs.paycraft.platform.currentTimeMillis
import com.mobilebytelabs.paycraft.provider.StripeProvider
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharedFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asSharedFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import org.mobilenativefoundation.store.store5.StoreReadResponse

/**
 * @param repo Optional Store5-backed [EntitlementRepository] (Phase 4). When wired (Android/iOS
 *   with the Phase-3 native client injected), [observeEntitlement]/[onForeground]/[onRestore]
 *   drive offline-correct, cache-first gating over the reconciled entitlement (D8, AC5/AC9). Left
 *   null on platforms/tests that gate purely through the legacy device-token path.
 */
class PayCraftBillingManager(
    private val service: PayCraftService,
    private val store: PayCraftStore,
    private val repo: EntitlementRepository? = null,
    private val nativeBillingClient: NativeBillingClient? = null,
    /**
     * Dispatcher for this manager's internal [scope]. Defaults to [Dispatchers.Default], which is
     * what every production caller gets.
     *
     * Injectable so a test can control WHEN the `init` coroutine runs relative to a caller's
     * actions. That ordering is not a detail — the init block resolves entitlement asynchronously,
     * so anything a user does during that window races it, and the only way to pin such a race
     * down deterministically is to drive the dispatcher. On `Dispatchers.Default` the interleaving
     * is up to the scheduler, which is exactly how the clobber this guards against showed up as an
     * intermittent test failure instead of a reproducible one.
     */
    dispatcher: CoroutineDispatcher = Dispatchers.Default,
    /** Which store a purchase is registered with. Injectable like [EntitlementRepository]'s, for JVM tests. */
    private val platform: () -> String = ::currentPlatform,
) : BillingManager {

    /**
     * Which billing ENVIRONMENT the entitlement calls address — `"test"` or `"live"`.
     *
     * POSITIVE KNOWLEDGE IS REQUIRED TO RETURN "live". The previous form was
     *
     *     if ((PayCraft.config?.provider as? StripeProvider)?.isTestMode == true) "test" else "live"
     *
     * which reads "live" whenever the question cannot be answered — and at startup it cannot:
     * `PayCraft.config` is null until the cloud `/config` fetch returns. Measured on mbs/cappy, a
     * physical OnePlus CPH2423, 2026-10-09:
     *
     *     16:14:14.426  [initialize]  build = Debug (android:debug-keystore-signature)
     *     16:14:14.481  [init]        stripeMode=live        <- 55 ms later, config still null
     *     16:14:15.409  [loadConfig]  apiKey=pk_test_…  mode=Test
     *
     * So a DEBUG build registered its device and read entitlements against LIVE
     * (`register_device(mode=live)` WRITES a row there) while its paywall came from TEST. That is
     * the F35 failure shape exactly — "the old code answered release on every platform that could
     * not tell, and nothing said so" — recurring in the one place BuildKind was not consulted.
     *
     * [PayCraft.mode] is the authority: it is derived from the build kind, which is known
     * SYNCHRONOUSLY at `initialize()` and cannot race the network. It is also the same derivation
     * `PayCraft.noLinkMessage` already uses, so this stops being a second implementation of
     * "which mode string do we send".
     *
     * A debug build therefore never transacts live, whatever config later says. The provider flag
     * can still select test on a release build — a host that deliberately configures a test-mode
     * Stripe provider means it — but it can no longer escalate test to live.
     *
     * `internal`, not `private`, so the rule is directly testable. The behavioural route to it
     * (`logIn` -> performRegisterAndLogin -> service.registerDevice) reads `DeviceTokenStore`, the
     * filesystem/Keychain singleton this module's tests document as non-deterministic in
     * commonTest — so asserting the resolved string is the only check that can actually run here,
     * and an unrunnable test would have left this defect unguarded.
     */
    internal val stripeMode: String
        get() = when {
            // Build-kind says test: binding. No config load can override it.
            PayCraft.mode == PayCraft.Mode.Test -> "test"

            // Explicit host choice on a non-debug build.
            (PayCraft.config?.provider as? StripeProvider)?.isTestMode == true -> "test"

            // Only a POSITIVE Live verdict reaches live money.
            PayCraft.mode == PayCraft.Mode.Live -> "live"

            // Unknown (no api key yet / indeterminate): never guess live where money is involved.
            else -> "test"
        }

    private val scope = payCraftScope(dispatcher)

    private val _isPremium = MutableStateFlow(false)
    override val isPremium: StateFlow<Boolean> = _isPremium.asStateFlow()

    // Consumable balances. ONLY ever written from a server answer — a refreshBalance() read or the
    // new balance a successful spend() returned (AR-013: a client-writable balance is forgeable
    // currency, so there is no local increment path and no setter).
    private val _balances = MutableStateFlow<Map<String, Int>>(emptyMap())
    override val balances: StateFlow<Map<String, Int>> = _balances.asStateFlow()

    // Owned one-time skus. Like _balances, only ever written from a server answer.
    private val _ownedSkus = MutableStateFlow<Set<String>>(emptySet())
    override val ownedSkus: StateFlow<Set<String>> = _ownedSkus.asStateFlow()

    private val _subscriptionStatus = MutableStateFlow(SubscriptionStatus())
    override val subscriptionStatus: StateFlow<SubscriptionStatus> = _subscriptionStatus.asStateFlow()

    private val _billingState = MutableStateFlow<BillingState>(BillingState.Loading)
    override val billingState: StateFlow<BillingState> = _billingState.asStateFlow()

    private val _userEmail = MutableStateFlow<String?>(null)
    override val userEmail: StateFlow<String?> = _userEmail.asStateFlow()

    private val _isInTrial = MutableStateFlow(false)
    override val isInTrial: StateFlow<Boolean> = _isInTrial.asStateFlow()

    private val _trialEndsAt = MutableStateFlow<String?>(null)
    override val trialEndsAt: StateFlow<String?> = _trialEndsAt.asStateFlow()

    /**
     * Backing flow for [subscriptionActivated].  replay=0 so late collectors
     * do not receive historical activations; extraBufferCapacity=1 ensures the
     * emit inside [applyPremiumResult] never suspends even if there is no active
     * collector at the exact moment of emission.
     */
    private val _subscriptionActivated = MutableSharedFlow<SubscriptionActivated>(
        replay = 0,
        extraBufferCapacity = 1,
    )
    override val subscriptionActivated: SharedFlow<SubscriptionActivated> =
        _subscriptionActivated.asSharedFlow()

    /**
     * Tracks the premium state observed during the most recent [applyPremiumResult]
     * call so we can detect the non-premium → premium rising edge and emit exactly once.
     * Initialised from the cached status so a warm-start re-apply does not re-fire.
     */
    private var lastObservedPremium: Boolean = store.getCachedSubscriptionStatus()?.isPremium ?: false

    /**
     * Cached conflict info so that after OAuth verifies identity we can
     * re-hydrate OwnershipVerified without losing conflicting device details.
     * Cleared when conflict is resolved or user logs out.
     */
    private var lastConflict: BillingState.DeviceConflict? = null

    /**
     * Completes once the saved identity (email) has been read. Everything that presents an app-user-id
     * to the server or decides premium at launch waits on it: before it, `_userEmail` is null for a
     * signed-in user, so the SDK spoke as the anonymous device — the server refused to bind a signed-in
     * buyer's purchase to it, the purchase stayed unacknowledged (Play refunds after 72h), and status
     * checks resolved "no stored email → Free" (device finding 2026-11-10, reels on 3.0.0).
     */
    private val identityLoaded = CompletableDeferred<Unit>()

    /** The app-user-id the server should see — only after the saved identity is known. */
    private suspend fun resolvedAppUserId(): String {
        identityLoaded.await()
        return _userEmail.value ?: PayCraft.deviceId
    }

    init {
        // Attach the store's always-on purchase stream and sweep anything left unfinished BEFORE
        // any other init work: a purchase that completed while the app was dead must be reconciled
        // whether or not the user opens the paywall.
        observeOutOfBandPurchases()
        reconcileUnfinishedPurchases()

        // Synchronous cache read — runs before any UI frame (no Loading flash)
        val cached = store.getCachedSubscriptionStatus()
        val lastSynced = store.getLastSyncedAt()
        if (cached != null) {
            applyCachedStatus(cached)
            PayCraftLogger.onFlow("init", "Cache hit: isPremium=${cached.isPremium}, lastSynced=$lastSynced")
        }

        // Async: email fetch (suspend) + conditional Supabase sync
        scope.launch {
            val savedEmail = try {
                store.getEmail()
            } catch (e: Exception) {
                PayCraftLogger.onError("init", "saved email unreadable — continuing anonymous: ${e.message}")
                null
            }
            if (!savedEmail.isNullOrBlank()) _userEmail.value = savedEmail
            identityLoaded.complete(Unit)
            PayCraftLogger.onFlow("init", "savedEmail=${savedEmail ?: "null"}, stripeMode=$stripeMode")
            // Re-present what the store holds BEFORE deciding premium. The server only hears about a
            // renewal / cancel from a store notification; when that channel is missing or late the
            // record goes stale while the store keeps billing. Syncing on launch means a missed
            // notification can never leave a paying user Free — and a reinstall needs no Restore tap.
            syncHeldStorePurchases(savedEmail?.takeIf { it.isNotBlank() } ?: PayCraft.deviceId)
            if (savedEmail.isNullOrEmpty()) {
                // ONLY while still unresolved. This write used to be unconditional, which made init
                // a late writer that could overwrite a more specific state resolved during its own
                // async window:
                //
                //   · a caller's synchronous Error (e.g. the blank-productId / no-native-client
                //     guards in purchaseViaPlayBilling) — the buyer watches the error disappear by
                //     itself a moment later, with nothing explaining why;
                //   · a cached Premium already applied by applyCachedStatus() above — a downgrade to
                //     Free, which contradicts the never-downgrade-while-offline guarantee (NFR-011,
                //     ADR-009).
                //
                // Loading is the initial value and means "no verdict yet", so gating on it writes
                // Free exactly when init really is the thing that resolved the question. Same guard
                // the post-purchase reconcile path below already uses, for the same reason.
                // A store subscription needs no email: ask the reconciled store entitlement first.
                val verdict = storeVerdict(PayCraft.deviceId)
                val storeStatus = (verdict as? StoreVerdict.Active)?.status
                if (verdict is StoreVerdict.Lapsed && _isPremium.value) {
                    // The cached Premium applied above is disproved by the server, not merely unchecked —
                    // the never-downgrade-while-offline rule does not apply to an authoritative answer.
                    // Keyed on isPremium, not billingState: a concurrent no-email refresh can already
                    // have set billingState = Free while leaving isPremium (the gate flag) true.
                    PayCraftLogger.onFlow("init", "No saved email → cached Premium lapsed → Free")
                    applyLapsed()
                } else if (_billingState.value is BillingState.Loading) {
                    if (storeStatus != null) {
                        PayCraftLogger.onFlow("init", "No saved email → store entitlement is active")
                        applyStorePremium(storeStatus)
                    } else {
                        PayCraftLogger.onFlow("init", "No saved email → Free")
                        // compareAndSet, not check-then-write: this coroutine runs on its own thread, so a
                        // caller's Error can land between the Loading check above and a plain assignment
                        // (CI saw exactly that — purchaseViaStoreKit_blankAppStoreProductId_isBlocked
                        // read Free). The CAS writes Free only if the state is STILL Loading.
                        if (verdict is StoreVerdict.Lapsed) {
                            applyLapsed()
                        } else {
                            _billingState.compareAndSet(BillingState.Loading, BillingState.Free)
                        }
                    }
                } else {
                    PayCraftLogger.onFlow(
                        "init",
                        "No saved email, but state already resolved to " +
                            "${_billingState.value::class.simpleName} — leaving it alone",
                    )
                }
                return@launch
            }

            _userEmail.value = savedEmail

            if (cached == null) {
                // No cache — must fetch from Supabase
                PayCraftLogger.onFlow("init", "No cache → fetching from Supabase")
                checkPremiumWithDeviceToken(savedEmail)
            } else if (SyncPolicy.isSyncDue(cached, lastSynced)) {
                // Cache applied above — background sync only if due
                PayCraftLogger.onFlow("init", "Cache stale → background sync")
                checkPremiumWithDeviceToken(savedEmail)
            } else {
                PayCraftLogger.onFlow("init", "Cache fresh → skipping network call")
            }
        }
    }

    override fun registerAndLogin(email: String) {
        val normalized = email.trim().lowercase()
        // VALIDATE BEFORE BINDING. This address is not a display field — it is the ENTITLEMENT
        // IDENTITY: it is persisted, sent to the PSP as the mandate's notify address, and echoed
        // back on every webhook, where `paycraft-webhook` routes the purchase by it. Accepting
        // whatever arrives means one bad keystroke permanently attaches a paying customer's
        // subscription to an address that reaches nobody.
        //
        // Observed on a live account: a subscription was created against
        // "mobilebytese[x]nsei@gmail.com" — a single transposed pair in a real user's address. That
        // one is VALID and so passes this check; a format test cannot catch a plausible typo, which
        // is exactly why the host app's authenticated identity should be what calls this (see
        // PayCraft.logIn's docs). What this DOES stop is the other half: empty strings, missing @,
        // stray whitespace and pasted display names becoming a permanent identity.
        if (!isPlausibleEmail(normalized)) {
            PayCraftLogger.onError(
                "logIn",
                "refusing to bind entitlement identity to a malformed address ('$normalized') — " +
                    "pass the signed-in user's address, or collect a valid one before calling logIn",
            )
            return
        }
        PayCraftLogger.onLogIn(normalized)
        _userEmail.value = normalized
        _billingState.value = BillingState.Loading
        scope.launch {
            store.saveEmail(normalized)
            PayCraft.refreshRealtimeIdentity() // re-bind entitlement channel to the new email (audit H3)
            performRegisterAndLogin(normalized)
        }
    }

    override fun logIn(email: String) = registerAndLogin(email)

    /**
     * Deliberately permissive: one `@`, something either side, a dot in the domain, no spaces.
     *
     * A stricter grammar rejects addresses that genuinely deliver (plus-tags, long TLDs, unicode
     * locals), and refusing a paying customer's real address is far worse than accepting an odd one.
     * The job here is to stop values that CANNOT be an address from becoming an identity.
     */
    private fun isPlausibleEmail(value: String): Boolean {
        if (value.isBlank() || value.any { it.isWhitespace() }) return false
        val at = value.indexOf('@')
        if (at <= 0 || at != value.lastIndexOf('@') || at == value.length - 1) return false
        val domain = value.substring(at + 1)
        return domain.contains('.') && !domain.startsWith('.') && !domain.endsWith('.')
    }

    // ─── Native in-app-purchase lanes (Payments-policy / Guideline-3.1.1 compliance) ─────────────

    /** Canonical states that mean the entitlement is currently premium (grace = active, D6). */
    private val premiumCanonicalStates = setOf("trial", "active", "active_non_renewing", "in_grace_period")

    override fun purchaseViaPlayBilling(plan: BillingPlan, email: String?) = purchaseNative(
        tag = "purchaseViaPlayBilling",
        plan = plan,
        email = email,
        productId = plan.storeBinding?.takeIf { it.provider == "google_play" }?.productId,
        provider = "google_play",
        storeLabel = "Play",
        notWiredError = "Google Play billing is not available on this device",
        misconfiguredError = "Google Play product not configured",
        // Google Play has a client-facing grant endpoint: register the purchaseToken server-side and
        // reflect the reconciled entitlement immediately.
        register = { purchase, resolvedProductId, appUserId, attemptId ->
            service.registerPlayPurchase(
                purchaseToken = purchase.purchaseToken,
                productId = resolvedProductId,
                appUserId = appUserId,
                packageName = purchase.packageName.orEmpty(),
                attemptId = attemptId,
                // A one-time managed product (timed access pass / store lifetime) reads purchases.products
                // server-side; a subscription reads subscriptionsv2. The server routes the inapp grant by
                // the catalogue (coin pack → balance lane, access pass → premium).
                productType = if (plan.nativeProductType == NativeProductType.ONE_TIME) "inapp" else "subs",
            )
        },
    )

    override fun purchaseViaStoreKit(plan: BillingPlan, email: String?) = purchaseNative(
        tag = "purchaseViaStoreKit",
        plan = plan,
        email = email,
        productId = plan.storeBinding?.takeIf { it.provider == "app_store" }?.productId,
        provider = "app_store",
        storeLabel = "StoreKit",
        notWiredError = "App Store billing is not available on this device",
        misconfiguredError = "App Store product not configured",
        // StoreKit now has a client-facing grant endpoint too (SK-4): post the signed transaction
        // to register-appstore, which JWS-verifies it and re-fetches authoritative status from the
        // App Store Server API. This removes the race where the client's reconcile read beat
        // Apple's ASSN-V2 webhook and the paywall reappeared straight after a successful payment.
        // ASSN-V2 keeps running as the async channel for renewals/refunds; both converge on the
        // same canonical record.
        register = { purchase, resolvedProductId, appUserId, attemptId ->
            service.registerAppStorePurchase(
                signedTransaction = purchase.purchaseToken, // StoreKit JWS rides in purchaseToken
                appUserId = appUserId,
                productId = resolvedProductId,
                attemptId = attemptId,
            )
        },
    )

    /**
     * Shared native-purchase driver for both store lanes (Play Billing / StoreKit). Enforces the
     * SAME fail-closed anti-steering contract on both: a missing product id or an unwired native
     * client sets [BillingState.Error] and NEVER opens the web page.
     *
     * @param register optional server grant step (Play has one, StoreKit does not). When non-null and
     *   it returns a premium entitlement, premium is reflected immediately; when non-null and it
     *   returns null, the purchase is surfaced as "could not be verified". When null (StoreKit), the
     *   purchase reconciles purely through the server refresh path (ASSN-V2 already delivered truth).
     */
    private fun purchaseNative(
        tag: String,
        plan: BillingPlan,
        email: String?,
        productId: String?,
        provider: String,
        storeLabel: String,
        notWiredError: String,
        misconfiguredError: String,
        register: (
            suspend (
                purchase: NativePurchase,
                productId: String,
                appUserId: String,
                attemptId: String,
            ) -> EntitlementDto?
        )?,
    ) {
        // A lifetime plan is a ONE_TIME product on Play; everything else is a subscription. Without
        // this the store lookup asked for a SUBS product that does not exist and the purchase
        // failed with "Product not found".
        val productType = plan.nativeProductType
        val native = nativeBillingClient
        if (native == null) {
            // No native client wired (e.g. the platform billing module not loaded). Fail CLOSED with
            // an error — we do NOT fall back to the web page (that is the violation we prevent).
            PayCraftLogger.onError(
                tag,
                "no NativeBillingClient wired for ${plan.id} — load the platform billing module",
            )
            _billingState.value = BillingState.Error(notWiredError)
            return
        }

        if (productId.isNullOrBlank()) {
            // ANTI-STEERING KEYSTONE: a misconfigured product must NOT open the browser on a native store.
            PayCraftLogger.onError(
                tag,
                "product id missing for ${plan.id} — refusing web fallback (store anti-steering)",
            )
            _billingState.value = BillingState.Error(misconfiguredError)
            return
        }

        val appUserId = email?.trim()?.lowercase()?.ifBlank { null }
            ?: _userEmail.value
            ?: PayCraft.deviceId
        if (!email.isNullOrBlank()) _userEmail.value = email.trim().lowercase()
        // The purchase attempt (paycraft-attempt-observability D4/D5): the paywall's plan pick opened it; a headless
        // checkout opens it here. It rides on the store receipt (Play profile id) and the server registration.
        val attemptId = PayCraft.attemptTracker.ensure(plan.sku)

        _billingState.value = BillingState.Loading
        scope.launch {
            when (val result = native.purchase(productId, appUserId, productType, attemptId)) {
                is NativePurchaseResult.Success -> {
                    val purchase = result.purchase
                    PayCraftLogger.onFlow(tag, "$storeLabel purchase OK (product=$productId)")

                    val entitlement = if (register != null) {
                        try {
                            register(purchase, productId, appUserId, attemptId)
                        } catch (e: Exception) {
                            PayCraftLogger.onError(tag, "server register failed: ${e.message}")
                            null
                        }
                    } else {
                        null
                    }

                    // Reflect premium immediately from the server-reconciled entitlement (authoritative
                    // response). grace = active per D6.
                    val nowPremium = entitlement != null &&
                        entitlement.canonicalState.lowercase() in premiumCanonicalStates
                    if (nowPremium) {
                        val status = SubscriptionStatus(
                            isPremium = true,
                            plan = entitlement.productId,
                            email = _userEmail.value,
                            provider = entitlement.provider,
                            expiresAt = entitlement.expiresAt?.let { millisToIso(it) },
                            willRenew = entitlement.willRenew,
                        )
                        _isPremium.value = true
                        _subscriptionStatus.value = status
                        _billingState.value = BillingState.Premium(status)
                        store.cacheSubscriptionStatus(status)
                        if (!lastObservedPremium) {
                            _subscriptionActivated.emit(SubscriptionActivated(sku = status.plan, isTrial = false))
                            PayCraft.onAttemptGranted()
                        }
                        lastObservedPremium = true
                        // ONLY NOW is it safe to tell the store we are done with this purchase.
                        // Acknowledging/finishing earlier drops it from the store's unfinished
                        // queue, so a failed server call would leave a paying customer with no
                        // entitlement and nothing to retry against.
                        finishPurchaseSafely(
                            native,
                            purchase,
                            tag,
                            // The catalogue too: a plan the paywall rebuilt from a Product carries no window.
                            consumable = plan.isRepurchasable || isRepurchasableStoreProduct(purchase.productId),
                        )
                    } else if (register != null && entitlement == null) {
                        // A grant endpoint EXISTS but did not confirm — surface the failure.
                        _billingState.value = BillingState.Error(
                            "Purchase completed but could not be verified. Contact support if premium doesn't unlock.",
                        )
                    }

                    // Then reconcile through the normal server path so the entitlement fully lands.
                    if (_billingState.value is BillingState.Loading) {
                        // register == null (StoreKit): nothing set Premium/Error, so state is still
                        // Loading. refreshStatus() would skip on its Loading guard — reconcile directly
                        // instead so ASSN-V2-delivered truth is picked up.
                        val reconcileEmail = _userEmail.value
                        if (reconcileEmail != null) {
                            checkPremiumWithDeviceToken(reconcileEmail)
                        } else {
                            _billingState.value = if (_isPremium.value) {
                                BillingState.Premium(_subscriptionStatus.value)
                            } else {
                                BillingState.Free
                            }
                        }
                    } else {
                        // state is Premium/Error → refreshStatus re-checks server truth for the device.
                        refreshStatus(force = true)
                    }
                }

                is NativePurchaseResult.Pending -> {
                    // Money is in flight (cash / UPI mandate / Ask to Buy). NOT an error and NOT an
                    // entitlement — the resolution arrives later on purchaseUpdates, which
                    // [observeOutOfBandPurchases] is collecting.
                    PayCraftLogger.onFlow(
                        tag,
                        "$storeLabel purchase PENDING for $productId — awaiting payment clearance",
                    )
                    _billingState.value = BillingState.PaymentPending(productId)
                }

                NativePurchaseResult.Cancelled -> {
                    PayCraftLogger.onFlow(tag, "$storeLabel purchase cancelled by user")
                    reportStoreAttempt(provider, productId, appUserId, "abandoned", attemptId, plan.sku)
                    PayCraft.onAttemptEnded(ResumeNudgeTrigger.CheckoutAbandon)
                    // Return to the pre-purchase resting state rather than an error.
                    _billingState.value = if (_isPremium.value) {
                        BillingState.Premium(_subscriptionStatus.value)
                    } else {
                        BillingState.Free
                    }
                }

                is NativePurchaseResult.Failed -> {
                    PayCraftLogger.onError(tag, "$storeLabel purchase failed: ${result.message}")
                    val failure = PayCraftFailure(
                        stage = PayCraftFailureStage.Provider,
                        errorClass = classifyStoreCode(result.code),
                        code = result.code ?: "store_error",
                        rawMessage = result.message,
                    )
                    reportStoreAttempt(provider, productId, appUserId, "payment_failed", attemptId, plan.sku, failure)
                    PayCraft.onAttemptEnded(ResumeNudgeTrigger.PaymentFail)
                    _billingState.value = BillingState.Error(result.message)
                }
            }
        }
    }

    /**
     * The store sheet ended without a purchase. Fire-and-forget: the report only feeds the merchant's
     * customer list and the attempt timeline, so it must never delay, fail or alter the buyer's flow.
     *
     * Two records, one attempt id: `record_store_attempt` (the customer list — neither store tells any server
     * about a purchase that never happened) and a paywall event (GOAL D10) so the failure reaches
     * `paywall_events` and the attempt's timeline where alert rules and the dashboard read it — a store
     * `connect_6` used to exist only in `checkout_attempts`. A cancel is a [PayCraftEventName.StepAbandon] at
     * checkout, not a failure: the buyer chose it.
     */
    private fun reportStoreAttempt(
        provider: String,
        productId: String,
        appUserId: String,
        outcome: String,
        attemptId: String,
        sku: String?,
        failure: PayCraftFailure? = null,
    ) {
        runCatching {
            PayCraft.analytics.emit(
                PayCraftEvent(
                    name = if (failure == null) PayCraftEventName.StepAbandon else PayCraftEventName.PurchaseFail,
                    step = PayCraftStep.Checkout,
                    platform = platform().ifEmpty { "android" },
                    sku = sku ?: productId,
                    provider = provider,
                    reason = failure?.code ?: "store_cancelled",
                    atMs = currentTimeMillis(),
                    country = runCatching { PayCraft.activeCountry }.getOrNull(),
                    experiment = PayCraft.activeExperiment?.experiment,
                    variant = PayCraft.activeExperiment?.variant,
                    attemptId = attemptId,
                    failure = failure,
                ),
            )
        }.onFailure { PayCraftLogger.onError("reportStoreAttempt", "event: ${it.message}") }
        scope.launch {
            try {
                service.recordStoreAttempt(provider, productId, appUserId, outcome, attemptId, failure?.code)
            } catch (e: Exception) {
                PayCraftLogger.onError("reportStoreAttempt", e.message)
            }
        }
    }

    /** A store's result code → the failure class it groups under (`connect_6` → `store_connect`). */
    internal fun classifyStoreCode(code: String?): String = when {
        code == null -> "store_other"
        code.startsWith("connect_") -> "store_connect"
        code.startsWith("purchase_") -> "store_purchase"
        code.startsWith("launch_") -> "store_launch"
        code.startsWith("query_") -> "store_query"
        code == "not_from_play" -> "store_install"
        code == "timeout" -> "timeout"
        code == "product_not_found" || code == "no_offer" -> "catalog"
        code == "no_activity" -> "sdk_state"
        else -> "store_other"
    }

    /**
     * Acknowledge/finish with the store, never letting a store failure break the user's session.
     * A failure leaves the purchase unacknowledged, which [reconcileUnfinishedPurchases] retries —
     * that retry is what stops Play auto-refunding it after 72 hours.
     */
    private suspend fun finishPurchaseSafely(
        native: NativeBillingClient,
        purchase: NativePurchase,
        tag: String,
        consumable: Boolean,
    ) {
        try {
            native.finishPurchase(purchase, consumable)
        } catch (e: Exception) {
            PayCraftLogger.onError(tag, "finishPurchase failed (will retry on reconcile): ${e.message}")
        }
    }

    /**
     * Collect the store's ALWAYS-ON purchase stream for the SDK's lifetime.
     *
     * Everything that happens outside a foreground `purchase()` call lands here: renewals, promo
     * redemptions, deferred payments clearing days later, Ask-to-Buy approvals, family-sharing
     * grants, purchases that completed while the app was backgrounded, and StoreKit transactions
     * left unfinished by an earlier failed reconcile. Before this existed every one of those was
     * dropped and the buyer stayed un-upgraded until some later manual refresh.
     */
    private fun observeOutOfBandPurchases() {
        val native = nativeBillingClient ?: return
        scope.launch {
            native.purchaseUpdates.collect { purchase ->
                if (purchase.isPending) {
                    PayCraftLogger.onFlow(
                        "purchaseUpdates",
                        "pending purchase observed for ${purchase.productId} — not granting yet",
                    )
                    _billingState.value = BillingState.PaymentPending(purchase.productId)
                    return@collect
                }
                PayCraftLogger.onFlow(
                    "purchaseUpdates",
                    "out-of-band purchase observed for ${purchase.productId} — reconciling",
                )
                registerAndFinish(native, purchase, "purchaseUpdates")
            }
        }
    }

    /**
     * Re-drive any purchase the store still considers unfinished.
     *
     * Play returns unacknowledged purchases from `queryPurchasesAsync` and auto-refunds them after
     * 72 hours; StoreKit re-delivers unfinished transactions on `Transaction.updates`. Sweeping on
     * start and foreground turns a transient failure at exactly the wrong moment into a retry
     * instead of a silently refunded customer.
     */
    private fun reconcileUnfinishedPurchases() {
        val native = nativeBillingClient ?: return
        scope.launch {
            val purchases = try {
                native.queryPurchases()
            } catch (e: Exception) {
                PayCraftLogger.onError("reconcileUnfinished", e.message)
                return@launch
            }
            purchases.filter { !it.isAcknowledged && !it.isPending }.forEach { purchase ->
                PayCraftLogger.onFlow(
                    "reconcileUnfinished",
                    "unacknowledged purchase ${purchase.productId} — re-registering",
                )
                registerAndFinish(native, purchase, "reconcileUnfinished")
            }
        }
    }

    /** Register a store purchase server-side, then finish it with the store if that succeeded. */
    private suspend fun registerAndFinish(native: NativeBillingClient, purchase: NativePurchase, tag: String) {
        val appUserId = resolvedAppUserId()
        val entitlement = try {
            service.registerStorePurchase(purchase, appUserId, platform())
        } catch (e: Exception) {
            PayCraftLogger.onError(tag, "server register failed — NOT finishing purchase: ${e.message}")
            return
        }

        if (entitlement == null) {
            // Both stores now have a grant endpoint, so a null here means the server did NOT
            // record the entitlement. Leave the purchase unfinished so the store keeps it in its
            // unfinished queue and the next reconcile retries it.
            PayCraftLogger.onError(tag, "server did not confirm ${purchase.productId} — leaving unfinished")
            refreshStatus(force = true)
            return
        }
        finishPurchaseSafely(native, purchase, tag, consumable = isRepurchasableStoreProduct(purchase.productId))
        refreshStatus(force = true)
    }

    override suspend fun checkTrialEligibility(): Boolean {
        val token = DeviceTokenStore.getToken()
        if (token.isNullOrBlank()) {
            // No registered device — treat as eligible (first-time user).
            return true
        }
        return try {
            service.isTrialEligible(token)
        } catch (e: Exception) {
            PayCraftLogger.onError("checkTrialEligibility", e.message)
            // Optimistic on failure — server will reject at checkout if ineligible.
            true
        }
    }

    override fun refreshStatus(force: Boolean) {
        // Before the saved identity is read, a signed-in user looks anonymous and this would decide
        // "no stored email → Free". Defer the refresh until it is known.
        if (!identityLoaded.isCompleted) {
            scope.launch {
                identityLoaded.await()
                refreshStatus(force)
            }
            return
        }
        val email = _userEmail.value
        val currentState = _billingState.value
        PayCraftLogger.onRefreshStatus(email)

        // Never refresh over a conflict/verification/transfer flow — a concurrent
        // re-register would overwrite OwnershipVerified with DeviceConflict. These
        // stay protected even under force.
        // A `Loading` window is only skipped when NOT forced: a realtime entitlement
        // push (force=true) MUST still land during an in-flight refresh, otherwise the
        // live update is silently dropped and falls back to the slow TTL (audit H5).
        val protectedFlow = currentState is BillingState.DeviceConflict ||
            currentState is BillingState.OwnershipVerified
        val loadingSkip = currentState is BillingState.Loading && !force
        if (protectedFlow || loadingSkip) {
            PayCraftLogger.onFlow(
                "refreshStatus",
                "SKIPPED — active flow in progress (state=${currentState::class.simpleName}, force=$force)",
            )
            return
        }

        if (email == null) {
            // This branch makes NO server call — with no identity there is nothing to look up, so it
            // simply asserts Free. That is a fine way to RESOLVE an unresolved state, but it is not
            // authoritative enough to erase an Error a specific user action produced: nothing was
            // checked, so nothing was disproved. Without this guard a foreground or TTL refresh
            // silently cleared a checkout error the buyer had not acknowledged — the same
            // disappearing-error shape as the init clobber above.
            //
            // Deliberately NOT added to the `protectedFlow` / `loadingSkip` guards at the top: those
            // govern whether a refresh runs at all, and widening them would change the forced-refresh
            // path that a realtime entitlement push depends on (audit H5). Keeping the check here, in
            // the no-identity branch only, leaves that interaction exactly as it was — a forced
            // refresh still passes the Loading window and still resolves Free when there is no email.
            if (currentState is BillingState.Error) {
                PayCraftLogger.onFlow(
                    "refreshStatus",
                    "no email, but state is Error — leaving it; this branch checked nothing",
                )
                return
            }
            if (repo != null) {
                scope.launch {
                    when (val verdict = storeVerdict(PayCraft.deviceId)) {
                        is StoreVerdict.Active -> applyStorePremium(verdict.status)
                        StoreVerdict.Lapsed -> applyLapsed()
                        StoreVerdict.Unknown -> _billingState.value = BillingState.Free
                    }
                }
                return
            }
            _billingState.value = BillingState.Free
            return
        }

        // Smart sync: skip network if cache is fresh (unless force=true)
        if (!force) {
            val cached = store.getCachedSubscriptionStatus()
            val lastSynced = store.getLastSyncedAt()
            if (cached != null && !SyncPolicy.isSyncDue(cached, lastSynced)) {
                PayCraftLogger.onFlow("refreshStatus", "Cache fresh → skipping (force=false)")
                return
            }
        }

        _billingState.value = BillingState.Loading
        scope.launch { checkPremiumWithDeviceToken(email) }
    }

    // ─── Gate 1: OAuth ────────────────────────────────────────────────────────

    override suspend fun loginWithOAuth(provider: OAuthProvider, idToken: String) {
        PayCraftLogger.onFlow("loginWithOAuth", "provider=$provider, idToken=${idToken.take(20)}...")
        // Capture conflict info before overwriting billingState with Loading
        val priorConflict = _billingState.value as? BillingState.DeviceConflict
            ?: lastConflict
        PayCraftLogger.onFlow(
            "loginWithOAuth",
            "priorConflict=${priorConflict != null}, lastConflict=${lastConflict != null}",
        )

        _billingState.value = BillingState.Loading

        val email = try {
            service.verifyOAuthToken(provider, idToken)
        } catch (e: Exception) {
            PayCraftLogger.onError("loginWithOAuth", e.message)
            _billingState.value = BillingState.Error(e.message ?: "OAuth verification failed")
            return
        }

        PayCraftLogger.onFlow("loginWithOAuth", "verifiedEmail=${email ?: "null"}")

        if (email == null) {
            PayCraftLogger.onFlow("loginWithOAuth", "→ Error: could not verify identity")
            _billingState.value = BillingState.Error("Could not verify your identity. Please try again.")
            return
        }
        applyVerifiedIdentity(email, priorConflict)
    }

    /**
     * PayCraft's own sign-in ([com.mobilebytelabs.paycraft.core.identity.VerifiedSignIn]) has had the
     * identity-token edge function verify [email]. Same outcome as [loginWithOAuth] — the token is
     * already verified, so there is nothing left to check.
     */
    override suspend fun onVerifiedSignIn(email: String) {
        val priorConflict = _billingState.value as? BillingState.DeviceConflict ?: lastConflict
        if (_userEmail.value.equals(email.trim(), ignoreCase = true) && priorConflict == null) {
            // Same account re-proven (Restore → sign in with the account already linked). This used to
            // `return` — built for a session observer re-emitting one identity — which left the restore
            // sheet with no state change and so no answer. Sign-in is now always an explicit tap: re-check.
            // Registering (not just refreshing) also consumes the verified sign-in claim — see performRegisterAndLogin.
            _billingState.value = BillingState.Loading
            performRegisterAndLogin(email.trim().lowercase(), afterVerifiedSignIn = true)
            return
        }
        _billingState.value = BillingState.Loading
        applyVerifiedIdentity(email, priorConflict)
    }

    private suspend fun applyVerifiedIdentity(email: String, priorConflict: BillingState.DeviceConflict?) {
        val normalized = email.trim().lowercase()
        _userEmail.value = normalized
        scope.launch {
            store.saveEmail(normalized)
            PayCraft.refreshRealtimeIdentity()
        }

        // If there's an active conflict and the verified email matches → ownership proven.
        val pendingToken = DeviceTokenStore.getToken()
        PayCraftLogger.onFlow(
            "loginWithOAuth",
            "pendingToken=${pendingToken?.take(
                20,
            )}, conflictEmail=${priorConflict?.email}, normalizedEmail=$normalized",
        )
        if (priorConflict != null &&
            pendingToken != null &&
            priorConflict.email.equals(normalized, ignoreCase = true)
        ) {
            PayCraftLogger.onFlow("loginWithOAuth", "→ OwnershipVerified (conflict match + token present)")
            _billingState.value = BillingState.OwnershipVerified(
                email = normalized,
                pendingToken = pendingToken,
                conflictingDeviceName = priorConflict.conflictingDeviceName,
                conflictingLastSeen = priorConflict.conflictingLastSeen,
                verifiedVia = VerificationMethod.OAUTH,
                supportEmail = PayCraft.config?.supportEmail ?: "",
                activeDevices = priorConflict.activeDevices,
                maxDevices = priorConflict.maxDevices,
            )
            return
        }

        // No prior conflict — treat as a fresh login
        PayCraftLogger.onFlow("loginWithOAuth", "→ No prior conflict, performing fresh register+login")
        performRegisterAndLogin(normalized, afterVerifiedSignIn = true)
    }

    // ─── Confirm transfer (after user confirms the dialog) ───────────────────

    override suspend fun confirmDeviceTransfer() = confirmDeviceTransfer(null)

    override suspend fun confirmDeviceTransfer(replaceDevice: String?) {
        // Try current billingState first; fall back to lastConflict + stored token if a race overwrote it
        var state = _billingState.value as? BillingState.OwnershipVerified
        PayCraftLogger.onFlow(
            "confirmDeviceTransfer",
            "currentState=${_billingState.value::class.simpleName}, isOwnershipVerified=${state != null}",
        )
        if (state == null && lastConflict != null) {
            // Race condition recovery: refreshStatus overwrote OwnershipVerified → DeviceConflict
            val token = DeviceTokenStore.getToken()
            PayCraftLogger.onFlow(
                "confirmDeviceTransfer",
                "Race recovery: lastConflict=${lastConflict != null}, storedToken=${token?.take(20)}",
            )
            // Snapshot once: lastConflict is cleared from other coroutines (logout, resolve), so
            // re-reading it with `!!` between checks could NPE mid-construction.
            val conflict = lastConflict
            if (token != null && conflict != null) {
                state = BillingState.OwnershipVerified(
                    email = conflict.email,
                    pendingToken = token,
                    conflictingDeviceName = conflict.conflictingDeviceName,
                    conflictingLastSeen = conflict.conflictingLastSeen,
                    verifiedVia = VerificationMethod.OAUTH,
                    supportEmail = conflict.supportEmail,
                    activeDevices = conflict.activeDevices,
                    maxDevices = conflict.maxDevices,
                )
                PayCraftLogger.onFlow("confirmDeviceTransfer", "→ Recovered OwnershipVerified from lastConflict")
            }
        }
        if (state == null) {
            PayCraftLogger.onFlow("confirmDeviceTransfer", "→ ABORT: no OwnershipVerified state available")
            return
        }
        val email = state.email
        val pendingToken = state.pendingToken
        // For transfer, the pending token itself serves as the server_token auth
        // (it was issued to this email during register_device)
        PayCraftLogger.onFlow("confirmDeviceTransfer", "email=$email, pendingToken=${pendingToken.take(20)}")

        _billingState.value = BillingState.Loading

        val ok = try {
            service.transferToDevice(pendingToken, pendingToken, replaceDevice)
        } catch (e: Exception) {
            PayCraftLogger.onError("confirmDeviceTransfer", e.message)
            false
        }

        PayCraftLogger.onFlow("confirmDeviceTransfer", "transferResult=$ok")
        PayCraft.reportEvent(PayCraftEventName.DeviceTransfer, PayCraftStep.DeviceLimit, if (ok) "done" else "failed")
        if (ok) {
            lastConflict = null
            DeviceTokenStore.saveToken(pendingToken) // token is now ACTIVE
            PayCraftLogger.onFlow("confirmDeviceTransfer", "→ Token saved, checking premium status...")
            checkPremiumWithDeviceToken(email)
        } else {
            PayCraftLogger.onFlow("confirmDeviceTransfer", "→ FAILED — showing error")
            _billingState.value = BillingState.Error("Transfer failed. Please try again or contact support.")
        }
    }

    // ─── Internal transfer (used by transferToDevice path) ───────────────────

    override suspend fun transferToDevice() {
        val email = _userEmail.value ?: return
        val token = DeviceTokenStore.getToken() ?: return
        val ok = try {
            service.transferToDevice(token, token)
        } catch (e: Exception) {
            PayCraftLogger.onError("transferToDevice", e.message)
            false
        }
        if (ok) {
            lastConflict = null
            checkPremiumWithDeviceToken(email)
        }
    }

    override suspend fun revokeCurrentDevice() {
        val email = _userEmail.value ?: return
        val token = DeviceTokenStore.getToken() ?: return
        try {
            service.revokeDevice(token, token)
        } catch (e: Exception) {
            PayCraftLogger.onError("revokeCurrentDevice", e.message)
        }
        DeviceTokenStore.clearToken()
        store.clearCache()
        _billingState.value = BillingState.Free
        _isPremium.value = false
    }

    override suspend fun activeDevices(): List<ActiveDevice> {
        val token = DeviceTokenStore.getToken() ?: return emptyList()
        return try {
            service.activeDevices(token)
        } catch (e: Exception) {
            PayCraftLogger.onError("activeDevices", e.message)
            emptyList()
        }
    }

    override suspend fun signOutDevice(deviceRef: String): Boolean {
        val token = DeviceTokenStore.getToken() ?: return false
        val self = activeDevices().firstOrNull { it.ref == deviceRef }?.thisDevice == true
        val ok = try {
            service.signOutDevice(token, deviceRef)
        } catch (e: Exception) {
            PayCraftLogger.onError("signOutDevice", e.message)
            false
        }
        if (ok && self) logOut()
        return ok
    }

    override fun logOut() {
        PayCraftLogger.onLogOut()
        _userEmail.value = null
        _isPremium.value = false
        _isInTrial.value = false
        _trialEndsAt.value = null
        _subscriptionStatus.value = SubscriptionStatus()
        _billingState.value = BillingState.Free
        lastConflict = null
        store.clearCache()
        scope.launch {
            store.clearEmail()
            PayCraft.refreshRealtimeIdentity()
        } // drop old user's entitlement channel (audit M1)
    }

    // ─── Store5 entitlement gating (Phase 4 — cache-first + revalidate) ───────

    /**
     * Cache-first, offline-correct gating over the reconciled entitlement (AC9).
     *
     * Binds to the Store5 CACHED stream ([EntitlementRepository.stream]); every emission
     * re-derives premium from the offline last-known-good via
     * [EntitlementRepository.isServableOffline] (grace = active / retry = inactive, D6), so gating
     * survives a network outage without over-serving an expired/on-hold subscription. No-op when
     * [repo] is not wired (legacy device-token-only platforms/tests).
     */
    fun observeEntitlement(appUserId: String) {
        val repo = repo ?: return
        scope.launch {
            repo.stream(appUserId).collect { response ->
                val entitlement = (response as? StoreReadResponse.Data)?.value ?: return@collect
                val servable = repo.isServableOffline(entitlement, currentTimeMillis())
                _isPremium.value = servable
                val status = entitlement.toSubscriptionStatus(email = _userEmail.value)
                _subscriptionStatus.value = status
                _billingState.value = if (servable) BillingState.Premium(status) else BillingState.Free
                PayCraftLogger.onFlow(
                    "observeEntitlement",
                    "state=${entitlement.canonicalState::class.simpleName}, servableOffline=$servable",
                )
            }
        }
    }

    /**
     * Revalidate on app foreground — forces a fresh server reconcile through the Store5
     * FRESH sibling ([EntitlementRepository.streamFresh], S5-DUAL). No-op when [repo] is unwired.
     */
    fun onForeground(appUserId: String) {
        // A socket dropped during background still LOOKS present, so realtime would silently stay
        // dead and only the TTL fallback would remain. Force both channels to rebuild.
        PayCraft.resubscribeRealtime()
        // Foreground is the other moment a purchase may have resolved while we were not running
        // (a pending payment clearing, an Ask-to-Buy approval, an acknowledgement that failed
        // last session and is now inside Play's 72-hour auto-refund window).
        reconcileUnfinishedPurchases()
        val repo = repo ?: return
        scope.launch {
            repo.streamFresh(appUserId)
                .first { it is StoreReadResponse.Data || it is StoreReadResponse.Error }
        }
    }

    /**
     * Revalidate on restore — identity-linked cross-platform restore keyed by the stable
     * app-user-id ([EntitlementRepository.restore], AC5). No-op when [repo] is unwired.
     */
    suspend fun onRestore(appUserId: String) {
        repo?.restore(appUserId)
    }

    override fun onAppForegrounded() {
        reconcileUnfinishedPurchases()
        scope.launch {
            syncHeldStorePurchases(resolvedAppUserId())
            // Always re-check, not only when something bound: a lapsed or cancelled subscription
            // is exactly the case where the store returns NOTHING and premium must still drop.
            refreshStatus(force = true)
        }
    }

    override suspend fun hasActiveSubscription(email: String): Boolean =
        email.isNotBlank() && service.hasActiveSubscription(email.trim())

    override suspend fun restoreStorePurchases(): Boolean {
        val repo = repo ?: return false
        val appUserId = resolvedAppUserId()
        runCatching { repo.restore(appUserId) }
            .onFailure { PayCraftLogger.onError("restoreStorePurchases", it.message) }
        val status = storeEntitlementStatus(appUserId) ?: return false
        applyStorePremium(status)
        return true
    }

    // ─── Private helpers ─────────────────────────────────────────────────────

    /**
     * The reconciled STORE entitlement for [appUserId] as a premium status, or null when there is
     * none servable (absent, expired, on hold, or the read failed). Network read: this answers "is
     * the user premium right now", which a stale cache must not decide (device finding 2026-10-31).
     */
    // ponytail: no offline fallback — every caller has already reached the server (or shows the
    // cached status first), and a null here cannot say whether the server was down or empty.
    private suspend fun storeEntitlementStatus(appUserId: String): SubscriptionStatus? =
        (storeVerdict(appUserId) as? StoreVerdict.Active)?.status

    /** The server's answer about [appUserId]'s store entitlement — [StoreVerdict.Unknown] when it could not be asked. */
    private suspend fun storeVerdict(appUserId: String): StoreVerdict {
        val repo = repo ?: return StoreVerdict.Unknown
        val entitlement = runCatching { repo.fresh(appUserId) }.getOrNull() ?: return StoreVerdict.Unknown
        if (!repo.isServableOffline(entitlement, currentTimeMillis())) return StoreVerdict.Lapsed
        return StoreVerdict.Active(entitlement.toSubscriptionStatus(email = _userEmail.value))
    }

    private sealed interface StoreVerdict {
        data class Active(val status: SubscriptionStatus) : StoreVerdict
        data object Lapsed : StoreVerdict
        data object Unknown : StoreVerdict
    }

    /**
     * Free, everywhere: the gate flag, the status, the state AND the cache. Setting only `billingState`
     * left `isPremium` (and the cached Premium) in place, so Settings read Free while every isPremium
     * gate — ads, HD — stayed unlocked, and the next launch restored Premium from the cache.
     */
    private fun applyLapsed() {
        _isPremium.value = false
        val status = SubscriptionStatus(isPremium = false, email = _userEmail.value)
        _subscriptionStatus.value = status
        _billingState.value = BillingState.Free
        store.cacheSubscriptionStatus(status)
        lastObservedPremium = false
    }

    private fun applyStorePremium(status: SubscriptionStatus) {
        _isPremium.value = true
        _subscriptionStatus.value = status
        _billingState.value = BillingState.Premium(status)
        store.cacheSubscriptionStatus(status)
        if (!lastObservedPremium) {
            scope.launch { _subscriptionActivated.emit(SubscriptionActivated(sku = status.plan, isTrial = false)) }
            PayCraft.onAttemptGranted()
        }
        lastObservedPremium = true
    }

    /**
     * Carry every purchase the store holds onto [appUserId] — run when the user signs in.
     *
     * A store purchase made before sign-in is bound to the anonymous device id. Signing in switches
     * the app-user-id to the email, which is the identity the OTHER platform resolves, so without
     * this the subscription stays on the device id and the second platform reads Free. The server
     * moves it only off an anonymous holder, so this can never take a purchase from another account.
     */
    private fun relinkStorePurchasesTo(appUserId: String) {
        scope.launch {
            if (syncHeldStorePurchases(appUserId) > 0) refreshStatus(force = true)
        }
    }

    /** [EntitlementRepository.syncHeldPurchases], failure-tolerant: a sync that cannot run is not an error. */
    private suspend fun syncHeldStorePurchases(appUserId: String): Int {
        val repo = repo ?: return 0
        return runCatching { repo.syncHeldPurchases(appUserId) }
            .onFailure { PayCraftLogger.onError("syncHeldStorePurchases", it.message) }
            .getOrDefault(0)
    }

    /**
     * [afterVerifiedSignIn]: identity-token/verify just bound a verified sign-in to this device (migration 193), and
     * only `register_device` consumes it — so the stored-token fast path is skipped. With a valid token the server's
     * same-device branch returns the SAME token; skipping it left the device unverified, and the metering RPCs refuse
     * a verified user's unverified device.
     */
    private suspend fun performRegisterAndLogin(email: String, afterVerifiedSignIn: Boolean = false) {
        relinkStorePurchasesTo(email)
        val mode = stripeMode
        val platform = PlatformInfo.platform
        val deviceName = PlatformInfo.deviceName
        val deviceId = PlatformInfo.deviceId
        PayCraftLogger.onFlow(
            "performRegisterAndLogin",
            "email=$email, mode=$mode, platform=$platform, deviceName=$deviceName, deviceId=$deviceId",
        )

        // Fast path: existing token already validated by server
        val existingToken = DeviceTokenStore.getToken()
        PayCraftLogger.onFlow("performRegisterAndLogin", "existingToken=${existingToken?.take(20) ?: "null"}")
        if (existingToken != null && !afterVerifiedSignIn) {
            val check = try {
                service.checkPremiumWithDevice(existingToken)
            } catch (e: Exception) {
                PayCraftLogger.onFlow("performRegisterAndLogin", "checkPremium exception: ${e.message}")
                null
            }
            PayCraftLogger.onFlow(
                "performRegisterAndLogin",
                "fastPath check: tokenValid=${check?.tokenValid}, isPremium=${check?.isPremium}",
            )
            if (check?.tokenValid == true && check.isBoundTo(email)) {
                PayCraftLogger.onFlow("performRegisterAndLogin", "→ Fast path: token valid, applying result")
                applyPremiumResult(email, check.isPremium, mode)
                return
            }
            // The check never reached the server (offline, timeout): the token is NOT known to be bad. Keep it and
            // the cached state; re-registering here minted a new device per offline launch and, past the device
            // limit, a new pending row each time (one member: 44 rows from 2 phones, 2026-11-17).
            if (check == null) {
                PayCraftLogger.onFlow("performRegisterAndLogin", "→ Check failed (network), keeping the stored token")
                return
            }
            // Token was revoked — clear and re-register below
            PayCraftLogger.onFlow("performRegisterAndLogin", "→ Token invalid/revoked, clearing and re-registering")
            DeviceTokenStore.clearToken()
        }

        // Register this device with the server
        PayCraftLogger.onFlow("performRegisterAndLogin", "Calling registerDevice...")
        val reg = try {
            service.registerDevice(email, platform, deviceName, deviceId, mode)
        } catch (e: Exception) {
            PayCraftLogger.onError("registerDevice", e.message)
            _billingState.value = BillingState.Error(e.message ?: "Device registration failed")
            return
        }

        PayCraftLogger.onFlow(
            "performRegisterAndLogin",
            "registerDevice result: token=${reg.deviceToken.take(
                20,
            )}, conflict=${reg.conflict}, conflictDevice=${reg.conflictingDeviceName}",
        )

        // Persist the server-issued token (even pending — stored for later activation)
        DeviceTokenStore.saveToken(reg.deviceToken)

        if (!reg.conflict) {
            PayCraftLogger.onFlow("performRegisterAndLogin", "→ No conflict, checking premium...")
            checkPremiumWithDeviceToken(email, mayReRegister = false)
        } else {
            PayCraftLogger.onFlow("performRegisterAndLogin", "→ CONFLICT detected")
            // No OTP budget probe here any more: the emailed-code gate was removed 2026-09-06, so
            // there is no per-day send budget to consult before deciding which gates to offer.
            val conflict = BillingState.DeviceConflict(
                email = email,
                pendingToken = reg.deviceToken,
                conflictingDeviceName = reg.conflictingDeviceName,
                conflictingLastSeen = reg.conflictingLastSeen,
                supportEmail = PayCraft.config?.supportEmail ?: "",
                activeDevices = reg.activeDevices,
                maxDevices = reg.maxDevices,
            )
            lastConflict = conflict
            _billingState.value = conflictState(conflict, afterVerifiedSignIn)
        }
    }

    /**
     * A verified sign-in's own registration hitting the limit: ownership is already proven, so the buyer goes straight
     * to picking a device to remove. [BillingState.DeviceConflict] would ask them to sign in again.
     */
    private fun conflictState(conflict: BillingState.DeviceConflict, afterVerifiedSignIn: Boolean): BillingState {
        if (!afterVerifiedSignIn) {
            PayCraftLogger.onFlow("performRegisterAndLogin", "→ Setting BillingState.DeviceConflict")
            return conflict
        }
        PayCraftLogger.onFlow("performRegisterAndLogin", "→ verified sign-in at the limit → OwnershipVerified")
        return BillingState.OwnershipVerified(
            email = conflict.email,
            pendingToken = conflict.pendingToken,
            conflictingDeviceName = conflict.conflictingDeviceName,
            conflictingLastSeen = conflict.conflictingLastSeen,
            verifiedVia = VerificationMethod.OAUTH,
            supportEmail = conflict.supportEmail,
            activeDevices = conflict.activeDevices,
            maxDevices = conflict.maxDevices,
        )
    }

    // mayReRegister = false for a token registered a moment ago: if the server rejects even that, registering
    // again loops forever, minting a device per pass (2026-11-17). Report the error instead.
    private suspend fun checkPremiumWithDeviceToken(email: String, mayReRegister: Boolean = true) {
        val token = DeviceTokenStore.getToken()
        val mode = stripeMode
        PayCraftLogger.onFlow(
            "checkPremiumWithDeviceToken",
            "email=$email, token=${token?.take(20) ?: "null"}, mode=$mode",
        )

        if (token == null) {
            PayCraftLogger.onFlow("checkPremiumWithDeviceToken", "→ No token, performing register+login")
            performRegisterAndLogin(email)
            return
        }

        try {
            val result = service.checkPremiumWithDevice(token)
            PayCraftLogger.onFlow(
                "checkPremiumWithDeviceToken",
                "result: isPremium=${result.isPremium}, tokenValid=${result.tokenValid}",
            )
            // A token registered for ANOTHER account (user switched sign-in on this device) answers for
            // that account — re-register for the current one, same as an invalid token.
            if ((!result.tokenValid || !result.isBoundTo(email)) && !mayReRegister) {
                PayCraftLogger.onError("checkPremiumWithDeviceToken", "server rejected a just-registered token")
                _billingState.value = BillingState.Error("Device registration was not accepted")
                return
            }
            if (!result.tokenValid || !result.isBoundTo(email)) {
                PayCraftLogger.onFlow(
                    "checkPremiumWithDeviceToken",
                    "→ Token invalid or bound to another account, re-registering",
                )
                DeviceTokenStore.clearToken()
                performRegisterAndLogin(email)
                return
            }
            PayCraftLogger.onFlow("checkPremiumWithDeviceToken", "→ Token valid, applying premium result")
            applyPremiumResult(email, result.isPremium, mode)
        } catch (e: Exception) {
            PayCraftLogger.onError("checkPremiumWithDeviceToken", e.message)
            _billingState.value = BillingState.Error(e.message ?: "Premium check failed")
        }
    }

    private fun applyCachedStatus(cached: SubscriptionStatus) {
        _isPremium.value = cached.isPremium
        _subscriptionStatus.value = cached
        // Trial state not persisted in PayCraftStore cache today — derive from
        // server on next refresh. Conservative defaults until then.
        _isInTrial.value = false
        _trialEndsAt.value = null
        _billingState.value = if (cached.isPremium) {
            BillingState.Premium(cached)
        } else {
            BillingState.Free
        }
    }

    private fun buildTrialInfo(trialEnd: String?): TrialInfo? = computeTrialInfo(trialEnd, currentTimeMillis())

    /** Epoch-millis (EntitlementDto wire format) → ISO-8601 string (SubscriptionStatus format). */
    @OptIn(kotlin.time.ExperimentalTime::class)
    private fun millisToIso(ms: Long): String = kotlin.time.Instant.fromEpochMilliseconds(ms).toString()

    private suspend fun applyPremiumResult(email: String, isPremium: Boolean, mode: String) {
        PayCraftLogger.onFlow("applyPremiumResult", "email=$email, isPremium=$isPremium, mode=$mode")
        val wasAlreadyPremium = lastObservedPremium
        _isPremium.value = isPremium
        if (isPremium) {
            val token = DeviceTokenStore.getToken()
            val sub = try {
                if (token != null) service.getSubscription(token) else null
            } catch (e: Exception) {
                // Keep the premium fallback (status renders with null plan/expiry) but make
                // the swallowed failure observable — otherwise a premium user silently
                // renders with no plan/expiry and there is no signal in logs.
                PayCraftLogger.onError("applyPremiumResult", e.message)
                null
            }
            // No web subscription but the server says premium → a STORE subscriber (176). Build the
            // status from the store entitlement, which carries the expiry; without it the cache had
            // no expiry and SyncPolicy kept showing Premium for up to a day after it lapsed.
            if (sub == null) {
                storeEntitlementStatus(email)?.let {
                    applyStorePremium(it)
                    return
                }
            }
            val status = SubscriptionStatus(
                isPremium = true,
                plan = sub?.plan,
                email = email,
                provider = sub?.provider,
                expiresAt = sub?.currentPeriodEnd,
                willRenew = sub?.cancelAtPeriodEnd != true,
            )
            val trial = buildTrialInfo(sub?.trialEnd)
            _isInTrial.value = trial != null
            _trialEndsAt.value = trial?.endsAt
            _subscriptionStatus.value = status
            _billingState.value = BillingState.Premium(status, trial)
            store.cacheSubscriptionStatus(status)
            PayCraftLogger.onStatusResult(
                email = email,
                isPremium = true,
                plan = sub?.plan,
                provider = sub?.provider,
                expiresAt = sub?.currentPeriodEnd,
                willRenew = sub?.cancelAtPeriodEnd != true,
            )

            // Emit activation exactly once on the non-premium → premium rising edge.
            // Re-runs while already premium (e.g. background refreshes) are silently skipped.
            if (!wasAlreadyPremium) {
                PayCraftLogger.onFlow(
                    "applyPremiumResult",
                    "Rising edge detected → emitting subscriptionActivated " +
                        "(sku=${sub?.plan}, isTrial=${trial != null})",
                )
                scope.launch {
                    _subscriptionActivated.emit(
                        SubscriptionActivated(sku = sub?.plan, isTrial = trial != null),
                    )
                }
                PayCraft.onAttemptGranted()
            }

            lastObservedPremium = true
        } else {
            // The web check reads only `subscriptions`; a STORE subscription lives in the reconciled
            // entitlement. Declaring Free without asking it is how a Play/App Store subscriber lost
            // premium on their first refresh after buying.
            storeEntitlementStatus(email)?.let {
                applyStorePremium(it)
                return
            }
            val status = SubscriptionStatus(isPremium = false, email = email)
            _isInTrial.value = false
            _trialEndsAt.value = null
            _subscriptionStatus.value = status
            // Not premium — but WHY? A renewal that failed (233) is shown as a billing issue the user can fix,
            // not as a bare Free. Every isPremium gate stays off either way.
            val issue = DeviceTokenStore.getToken()?.let { t -> runCatching { service.getBillingIssue(t) }.getOrNull() }
            _billingState.value = if (issue != null) {
                BillingState.BillingIssue(
                    plan = issue.plan,
                    updateUrl = issue.hostedInvoiceUrl,
                    resolveBy = issue.resolveBy,
                    provider = issue.provider,
                )
            } else {
                BillingState.Free
            }
            store.cacheSubscriptionStatus(status)
            PayCraftLogger.onStatusResult(
                email = email,
                isPremium = false,
                plan = null,
                provider = null,
                expiresAt = null,
                willRenew = false,
            )
            lastObservedPremium = false
        }
    }

    // ─── Consumable balances ────────────────────────────────────────────────────────────────────

    /**
     * Read [sku]'s balance from the server and publish it to [balances].
     *
     * The subject is NOT a parameter: the server derives it from this device's token (migration
     * 159). Before that, these RPCs took a caller-supplied subject id, which both let one holder of
     * the publishable key read another user's balance AND made the call impossible to make honestly
     * — `entitlement_subject_resolve` is service_role-only, so a client could never learn its own
     * subject id to pass.
     *
     * No token (signed out, not yet registered) is 0 WITHOUT a server round-trip, and the map is
     * left untouched: publishing a 0 here would be indistinguishable from a real zero balance and
     * would make the UI offer a spend that cannot succeed.
     */

    /**
     * Read ownership of [sku] from the server into [ownedSkus].
     *
     * Note this REMOVES the sku on a false, rather than only adding on a true. A refund or a failed
     * verification has to be able to close a gate that an earlier purchase opened; an add-only set
     * would leave content unlocked forever after the first true.
     */
    override suspend fun refreshOwnership(sku: String): Boolean {
        val token = DeviceTokenStore.getToken()
        if (token.isNullOrBlank()) return false
        val owned = service.owns(token, sku)
        _ownedSkus.update { if (owned) it + sku else it - sku }
        return owned
    }

    override suspend fun refreshBalance(sku: String): Int {
        val token = DeviceTokenStore.getToken()
        if (token.isNullOrBlank()) return 0
        val balance = service.balanceOf(token, sku)
        _balances.update { it + (sku to balance) }
        return balance
    }

    /**
     * Spend [quantity] of [sku], server-checked and atomic.
     *
     * The service returns null for BOTH a transport failure and `insufficient_balance`, and the
     * distinction cannot be recovered here. Both map to [Result.failure] — which is the safe
     * collapse, because the one outcome that must never happen is treating a network error as a
     * successful spend and handing over the goods. The caller's message is the same either way.
     */
    override suspend fun spend(sku: String, quantity: Int, idempotencyKey: String): Result<Int> {
        val token = DeviceTokenStore.getToken()
        if (token.isNullOrBlank()) {
            return Result.failure(IllegalStateException("no registered device - cannot spend"))
        }
        val newBalance = service.spendBalance(token, sku, quantity, idempotencyKey)
            ?: return Result.failure(IllegalStateException("spend rejected (insufficient balance or unreachable)"))
        // Server-returned value, so this is still a server write (AR-013), not a local decrement.
        _balances.update { it + (sku to newBalance) }
        return Result.success(newBalance)
    }

    override suspend fun earn(sku: String, quantity: Int, eventId: String): Int {
        val token = DeviceTokenStore.getToken()
            ?: throw IllegalStateException("no registered device - cannot earn")
        if (token.isBlank()) throw IllegalStateException("no registered device - cannot earn")
        val newBalance = service.earnBalance(token, sku, quantity, eventId)
            ?: throw IllegalStateException("earn rejected (unreachable, or sku has no daily_earn_cap)")
        // Server-returned, and possibly CLAMPED below what was asked — the cap working, not an error.
        _balances.update { it + (sku to newBalance) }
        return newBalance
    }
}
