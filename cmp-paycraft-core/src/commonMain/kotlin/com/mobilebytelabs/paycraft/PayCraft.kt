package com.mobilebytelabs.paycraft

import com.mobilebytelabs.paycraft.analytics.AttemptTracker
import com.mobilebytelabs.paycraft.analytics.PayCraftAnalytics
import com.mobilebytelabs.paycraft.analytics.PayCraftAnalyticsListener
import com.mobilebytelabs.paycraft.analytics.PayCraftEvent
import com.mobilebytelabs.paycraft.analytics.PayCraftEventName
import com.mobilebytelabs.paycraft.analytics.PayCraftStep
import com.mobilebytelabs.paycraft.analytics.mintAttemptId
import com.mobilebytelabs.paycraft.attribution.AttributionIdsSync
import com.mobilebytelabs.paycraft.billing.CheckoutLane
import com.mobilebytelabs.paycraft.billing.NativeBillingClient
import com.mobilebytelabs.paycraft.billing.NativeDisplayPrice
import com.mobilebytelabs.paycraft.billing.resolveAdvertisedTrialDays
import com.mobilebytelabs.paycraft.billing.resolveCheckoutLane
import com.mobilebytelabs.paycraft.billing.storeAppAccountToken
import com.mobilebytelabs.paycraft.config.ConfigCache
import com.mobilebytelabs.paycraft.config.ConfigResult
import com.mobilebytelabs.paycraft.config.CouponDto
import com.mobilebytelabs.paycraft.config.ProductDto
import com.mobilebytelabs.paycraft.config.ProviderDto
import com.mobilebytelabs.paycraft.config.SuiteConfig
import com.mobilebytelabs.paycraft.config.readBundledSuiteConfigJsonOrNull
import com.mobilebytelabs.paycraft.config.withExperimentAssigned
import com.mobilebytelabs.paycraft.contract.PayCraftContract
import com.mobilebytelabs.paycraft.core.AdFreeEntitlement
import com.mobilebytelabs.paycraft.core.BillingManager
import com.mobilebytelabs.paycraft.core.EntitlementSnapshot
import com.mobilebytelabs.paycraft.core.MonetizationMode
import com.mobilebytelabs.paycraft.core.MonetizationModeResolver
import com.mobilebytelabs.paycraft.core.PaywallPresentation
import com.mobilebytelabs.paycraft.core.SessionDebounce
import com.mobilebytelabs.paycraft.core.TrialSnapshot
import com.mobilebytelabs.paycraft.core.identity.ConsumerAuth
import com.mobilebytelabs.paycraft.core.identity.ConsumerIdentityLink
import com.mobilebytelabs.paycraft.core.identity.ConsumerLinkFailure
import com.mobilebytelabs.paycraft.core.identity.ConsumerSessionVerifier
import com.mobilebytelabs.paycraft.core.identity.SignInState
import com.mobilebytelabs.paycraft.core.identity.VerifiedSignIn
import com.mobilebytelabs.paycraft.core.identity.signInFailure
import com.mobilebytelabs.paycraft.debug.PayCraftError
import com.mobilebytelabs.paycraft.debug.PayCraftLogger
import com.mobilebytelabs.paycraft.debug.payCraftScope
import com.mobilebytelabs.paycraft.model.BillingBenefit
import com.mobilebytelabs.paycraft.model.BillingPlan
import com.mobilebytelabs.paycraft.model.BillingState
import com.mobilebytelabs.paycraft.model.SubscriptionActionResult
import com.mobilebytelabs.paycraft.network.CheckoutInitiateClient
import com.mobilebytelabs.paycraft.network.CouponClient
import com.mobilebytelabs.paycraft.network.PayCraftRealtime
import com.mobilebytelabs.paycraft.network.PayCraftService
import com.mobilebytelabs.paycraft.notify.NudgeConfig
import com.mobilebytelabs.paycraft.notify.ResumeNudgeEligibility
import com.mobilebytelabs.paycraft.notify.ResumeNudgeIds
import com.mobilebytelabs.paycraft.notify.ResumeNudgeScheduler
import com.mobilebytelabs.paycraft.notify.ResumeNudgeTrigger
import com.mobilebytelabs.paycraft.persistence.PayCraftStore
import com.mobilebytelabs.paycraft.platform.BuildKind
import com.mobilebytelabs.paycraft.platform.DeviceFingerprint
import com.mobilebytelabs.paycraft.platform.DeviceTokenStore
import com.mobilebytelabs.paycraft.platform.NotificationPermission
import com.mobilebytelabs.paycraft.platform.PlatformInfo
import com.mobilebytelabs.paycraft.platform.appBuildOrNull
import com.mobilebytelabs.paycraft.platform.currentTimeMillis
import com.mobilebytelabs.paycraft.platform.osVersionOrNull
import com.mobilebytelabs.paycraft.platform.platformSettings
import com.mobilebytelabs.paycraft.provider.PaymentProvider
import com.mobilebytelabs.paycraft.provider.withEmailParam
import com.mobilebytelabs.paycraft.winback.ExitSurveyConfig
import com.mobilebytelabs.paycraft.winback.ExitSurveyGate
import com.mobilebytelabs.paycraft.winback.WinbackOffer
import com.mobilebytelabs.paycraft.winback.WinbackResult
import io.ktor.client.HttpClient
import io.ktor.client.call.body
import io.ktor.client.plugins.contentnegotiation.ContentNegotiation
import io.ktor.client.request.get
import io.ktor.client.request.header
import io.ktor.client.request.parameter
import io.ktor.client.request.post
import io.ktor.client.request.setBody
import io.ktor.client.statement.HttpResponse
import io.ktor.http.isSuccess
import io.ktor.serialization.kotlinx.json.json
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Job
import kotlinx.coroutines.channels.BufferOverflow
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.delay
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharedFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asSharedFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.serialization.SerializationException
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import org.koin.mp.KoinPlatform

/**
 * PayCraft — the single SDK entry point.
 *
 * ```kotlin
 * PayCraft.initialize(apiKey = "pk_live_…")
 * ```
 *
 * All products, providers, pricing, and paywall styling are fetched from your PayCraft
 * dashboard (https://paycraft.mobilebytesensei.com) and refreshed on a tiered cache policy. The SDK
 * exposes no other configuration surface — change anything in the dashboard, your apps
 * pick it up on the next refresh.
 */
object PayCraft {

    /**
     * Decodes a [SuiteConfig] from the config endpoint and from the bundled fallback — one instance,
     * because building a Json format per decode is slow.
     */
    private val suiteConfigJson = Json {
        ignoreUnknownKeys = true
        isLenient = true
        // An explicit `null` for a non-nullable field with a default falls back to that
        // default. kotlinx applies a default ONLY when the key is ABSENT, so an explicit
        // `"template": null` throws — and the config endpoint sends explicit nulls for every
        // unset column of a tenant that has not finished configuring its paywall
        // (`tenant_id`, `template`, `theme_jsonb`, `branding` …). Without this, a brand-new
        // tenant's config failed to decode ENTIRELY and fell through every resilience layer
        // to "Something went wrong" on the first paywall its owner ever opened.
        coerceInputValues = true
    }

    @PayCraftInternalApi
    var config: PayCraftConfig? = null
        private set

    private val _suiteConfigFlow = MutableStateFlow<SuiteConfig?>(null)

    /**
     * Reactive SuiteConfig stream. Compose UIs (paywall, banner) MUST collect this
     * so they recompose when the async cloud fetch — or an explicit [refreshConfig] —
     * publishes an updated config from the dashboard. Reading the non-reactive
     * [suiteConfig] snapshot does NOT trigger recomposition, which is why dashboard
     * edits previously failed to surface in consumer apps until a cold relaunch.
     */
    val suiteConfigFlow: StateFlow<SuiteConfig?> = _suiteConfigFlow.asStateFlow()

    private val _configResultFlow = MutableStateFlow<ConfigResult>(ConfigResult.Loading)

    /**
     * WHICH resilience layer answered, and how much the answer should be trusted.
     *
     * [suiteConfigFlow] deliberately still exists and still emits — every existing consumer keeps
     * working unchanged. What it cannot express is the difference between "no config yet", "the
     * fetch failed", and "this is last week's cache": all three are null or an indistinguishable
     * value there, which is why an offline user sat on a spinner forever. Collect THIS flow to tell
     * those apart.
     */
    val configResultFlow: StateFlow<ConfigResult> = _configResultFlow.asStateFlow()

    /**
     * The most recent SDK failure (config fetch, store connection, purchase registration, RPC, an
     * uncaught background exception), or null. Billing failures that do not change [BillingState]
     * — a background re-sync, an out-of-band purchase the server refused — used to leave the user
     * on Free with only a log line; collect this to report them (e.g. to Crashlytics as non-fatal).
     */
    val lastError: StateFlow<PayCraftError?> get() = PayCraftLogger.lastError

    @PayCraftInternalApi
    val suiteConfig: SuiteConfig? get() = _suiteConfigFlow.value

    internal var backend: PayCraftBackend = PayCraftBackend.Cloud
        private set

    internal var apiKey: String? = null
        private set

    /**
     * Whether a usable publishable key has been supplied to [initialize].
     *
     * THE SDK OWNS THIS QUESTION. Consumers previously had to answer it themselves — reading their
     * own build config for a `pk_` key and branching their DI on the result — which meant every host
     * app re-implemented the SDK's provisioning rule and could disagree with it. Ask here instead.
     *
     * Resolving [com.mobilebytelabs.paycraft.core.BillingManager] is valid whether or not this is
     * true: unconfigured, the SDK reports a Free entitlement rather than throwing, so a host can
     * wire billing unconditionally and let the SDK decide what it can deliver.
     */
    // Accepts ANY `pk_` publishable key. Under the one-key-per-app model the prefix no longer
    // carries mode AT ALL — see [mode], which no longer reads it. A plain `pk_…` is the norm;
    // `pk_test_`/`pk_live_` spellings still work but mean nothing beyond being publishable.
    // Rejecting a plain key here would report a correctly-provisioned app as unconfigured and
    // silently drop it to local-first entitlements.
    val isConfigured: Boolean
        get() = apiKey?.startsWith("pk_") == true && apiKey?.startsWith("pk_YOUR") != true

    /**
     * Stable per-(device, app) fingerprint. Available for consumer-app analytics
     * (DAU/MAU dashboards, A/B-test bucketing, crash-correlation). PayCraft sends it only as
     * the device reference on paywall events ([analytics]), never with personal data — Stripe-style test/live mode duality is
     * resolved purely by the [apiKey] prefix.
     *
     * Computed lazily on first access. Logged at `initialize()` for debug visibility.
     */
    val deviceId: String by lazy { DeviceFingerprint.get() }

    /**
     * Paywall analytics (GOAL D1/D2): every step a buyer takes through the paywall, as catalog events
     * ([com.mobilebytelabs.paycraft.analytics.PayCraftEventName]). Each event goes to [analyticsListener] — the
     * app's own analytics — and, batched, to PayCraft's `events` endpoint, which powers the dashboard funnel.
     * Set [PayCraftAnalytics.ingestEnabled] to false to honour a consent decision for PayCraft's copy.
     */
    val analytics: PayCraftAnalytics by lazy {
        // Persisted: a batch the ingest did not take is retried with backoff and survives a restart (D14).
        // The flush loop starts in initialize(), not here: an event emitted before initialize (the billing manager
        // reports every purchase result) queues instead of starting an endless loop with nothing to send to.
        PayCraftAnalytics(
            send = ::postEvents,
            settings = runCatching { platformSettings() }.getOrNull(),
            stamp = { it.withApp(resolvedAppVersion(), PlatformInfo.appBuildOrNull(), PlatformInfo.osVersionOrNull()) },
        )
    }

    /** What the app passed as `appVersion` to [initialize] — used where the platform reports none (desktop, web). */
    private var hostAppVersion: String? = null

    /** The platform's own version name wins (Android, iOS); else the one the app passed to [initialize]. */
    private fun resolvedAppVersion(): String? =
        runCatching { PlatformInfo.appVersion }.getOrNull()?.takeIf { it.isNotBlank() } ?: hostAppVersion

    /**
     * Emits a catalog event from an SDK surface that is not the paywall funnel (restore, identity screens, device
     * transfer), with the platform, country and experiment every event carries. The app version, build and OS
     * version are added by [analytics] itself.
     */
    @PayCraftInternalApi
    fun reportEvent(name: PayCraftEventName, step: PayCraftStep, reason: String? = null, provider: String? = null) {
        runCatching {
            val experiment = activeExperiment
            analytics.emit(
                PayCraftEvent(
                    name = name,
                    step = step,
                    platform = runCatching { PlatformInfo.platform.lowercase() }.getOrDefault("android"),
                    country = runCatching { activeCountry }.getOrNull(),
                    provider = provider,
                    reason = reason,
                    atMs = currentTimeMillis(),
                    experiment = experiment?.experiment,
                    variant = experiment?.variant,
                ),
            )
        }.onFailure { PayCraftLogger.onError("reportEvent", "${name.wire}: ${it.message}") }
    }

    /** `paycraft_sign_in_fail` for a cancelled / failed sign-in [state]; anything else is ignored. */
    @PayCraftInternalApi
    fun reportSignInFailure(state: SignInState) {
        val (provider, reason) = signInFailure(state) ?: return
        reportEvent(PayCraftEventName.SignInFail, PayCraftStep.SignIn, reason = reason, provider = provider)
    }

    // ─── Purchase attempts + resume reminder (paycraft-attempt-observability D4 / D10–D12) ────────────────

    /**
     * The purchase attempt in progress — minted when a plan is picked (or a checkout starts without one), carried by
     * every paywall event, the checkout request, the Play receipt and the store registration.
     */
    @PayCraftInternalApi
    val attemptTracker: AttemptTracker by lazy {
        AttemptTracker(
            now = ::currentTimeMillis,
            newId = { mintAttemptId(currentTimeMillis()) },
            platform = { runCatching { PlatformInfo.platform.lowercase() }.getOrDefault("android") },
        ) { analytics.emit(it) }
    }

    // ── Opening a URL ────────────────────────────────────────────────────────────────────────────

    /** A page the OS refused to open. [sku] is the plan being bought, null for a link that is not a checkout. */
    @PayCraftInternalApi
    data class UrlOpenRefused(val url: String, val sku: String?)

    private val _urlOpenRefusals = MutableSharedFlow<UrlOpenRefused>(extraBufferCapacity = 8)

    /**
     * Every refusal [PayCraftPlatform.openUrl] reported. The paywall collects it to show an error and fail the
     * attempt — before this existed, iOS declined the deprecated `openURL(_:)` for every Stripe checkout and the
     * SDK reported a launched checkout while the buyer saw the sheet close and nothing else (Reels Downloader,
     * 2026-12-04: zero Stripe attempts since late November).
     */
    @PayCraftInternalApi
    val urlOpenRefusals: SharedFlow<UrlOpenRefused> = _urlOpenRefusals.asSharedFlow()

    /** The browser launcher. A test replaces it to decide what the OS answers. */
    @PayCraftInternalApi
    var urlOpener: (url: String, onResult: (Boolean) -> Unit) -> Unit =
        { url, onResult -> PayCraftPlatform.openUrl(url, onResult) }

    /** Open [url] in the browser and publish a refusal on [urlOpenRefusals]. Every browser-bound link uses this. */
    @PayCraftInternalApi
    fun openUrlReporting(url: String, sku: String? = null) {
        // Send what is queued NOW. The browser takes the foreground at once and iOS suspends this app before the
        // 5 s flush timer can fire; a queue persists only after a flush, so the `checkout_start` emitted a moment
        // ago was lost whenever the hand-off was immediate (a Stripe payment link). Razorpay was reported because
        // its server round-trip kept the app awake past the timer — measured on the simulator, 2026-12-04.
        applicationScope.launch { runCatching { analytics.flush() } }
        urlOpener(url) { opened ->
            if (!opened) {
                PayCraftLogger.onError("openUrl", "the OS refused to open the page for ${sku ?: "a link"}")
                _urlOpenRefusals.tryEmit(UrlOpenRefused(url, sku))
            }
        }
    }

    private val nudgeScheduler: ResumeNudgeScheduler by lazy { ResumeNudgeScheduler() }
    private val nudgeEligibility: ResumeNudgeEligibility by lazy {
        ResumeNudgeEligibility(
            settings = platformSettings(),
            now = ::currentTimeMillis,
            permissionGranted = { NotificationPermission.isGranted() },
        ) { analytics.emit(it) }
    }

    /** One decision at a time: a store cancel and the paywall's close can report the same abandon together. */
    private val nudgeLock = Mutex()

    /** The tenant's reminder from the last `/config` (persisted, so a cold offline start keeps their choice). */
    private val nudgeConfig: NudgeConfig
        get() = runCatching { platformSettings().getStringOrNull(KEY_NUDGE_CONFIG) }.getOrNull()
            ?.let { PayCraftContract.decodeNudgeConfig(it) }
            ?: NudgeConfig.Default

    /**
     * Asks the user to allow notifications, so PayCraft can send ONE reminder after a checkout they did not finish
     * (delay and copy from your dashboard; at most one a week; never after they subscribe). Call it at a moment
     * your app chooses — onboarding, a settings toggle, after a first success. **PayCraft never asks by itself**: if
     * permission is not granted, no reminder is scheduled. Returns whether notifications are allowed afterwards;
     * false on platforms without reminders (desktop, web). Android needs `POST_NOTIFICATIONS` in the app manifest.
     */
    suspend fun requestNotificationPermission(): Boolean =
        runCatching { nudgeScheduler.isSupported && nudgeScheduler.requestPermission() }.getOrDefault(false)

    /**
     * The open attempt ended without a purchase — the buyer backed out of checkout, or the payment failed. The attempt
     * stays open for a retry; the resume reminder is scheduled when [ResumeNudgeEligibility] allows it.
     */
    @PayCraftInternalApi
    fun onAttemptEnded(trigger: ResumeNudgeTrigger) {
        val attemptId = attemptTracker.current ?: return
        val sku = attemptTracker.currentSku
        if (!isConfigured || backend is PayCraftBackend.Mock || !nudgeScheduler.isSupported) return
        // The reminder names the subscription the buyer picked ("Your Pro Monthly plan is saved …").
        val config = nudgeConfig.personalized(plans.firstOrNull { it.sku == sku }?.name)
        applicationScope.launch {
            nudgeLock.withLock {
                if (!nudgeEligibility.shouldSchedule(trigger, attemptId, config, sku)) return@withLock
                runCatching { nudgeScheduler.schedule(attemptId, config) }
                    .onSuccess {
                        nudgeEligibility.recordScheduled(attemptId, trigger, sku)
                        PayCraftLogger.onFlow(
                            "resumeNudge",
                            "scheduled in ${config.delayMs / 1_000}s (${trigger.wire})",
                        )
                    }
                    .onFailure { PayCraftLogger.onError("resumeNudge", "schedule: ${it.message}") }
            }
        }
    }

    /** Premium arrived: the attempt is over and no reminder may follow. */
    internal fun onAttemptGranted() {
        runCatching { attemptTracker.granted() }
        if (!nudgeScheduler.isSupported) return
        applicationScope.launch {
            nudgeLock.withLock {
                runCatching {
                    nudgeEligibility.cancelOnSubscribe()
                    nudgeScheduler.cancelAll()
                }.onFailure { PayCraftLogger.onError("resumeNudge", "cancel on subscribe: ${it.message}") }
            }
        }
    }

    /**
     * The buyer tapped the resume reminder for [attemptId]: record it and raise the paywall through
     * [paywallPresentation] — the host renders the SDK's own paywall there, as for any other request.
     */
    internal fun onNudgeOpened(attemptId: String) {
        runCatching { nudgeEligibility.recordOpened(attemptId) }
            .onFailure { PayCraftLogger.onError("resumeNudge", "open: ${it.message}") }
        PayCraftLogger.onFlow("resumeNudge", "opened — presenting the paywall")
        _paywallPresentation.value = PaywallPresentation.Shown(trigger = PaywallPresentation.Shown.Trigger.ResumeNudge)
    }

    /**
     * For an iOS app that installs its OWN `UNUserNotificationCenter` delegate: forward each tapped notification's
     * request identifier here. Returns true when it was PayCraft's resume reminder (the paywall is then raised);
     * false for the app's own notifications. Apps without a delegate need nothing — PayCraft installs one. Android
     * apps never call this.
     */
    fun onNotificationOpened(identifier: String): Boolean {
        val attemptId = ResumeNudgeIds.attemptIdOf(identifier) ?: return false
        onNudgeOpened(attemptId)
        return true
    }

    private val _appForegrounds = MutableSharedFlow<Unit>(
        extraBufferCapacity = 1,
        onBufferOverflow = BufferOverflow.DROP_OLDEST,
    )

    /** Each return of the app to the foreground — e.g. the buyer coming back from a hosted checkout page. */
    @PayCraftInternalApi
    val appForegrounds: SharedFlow<Unit> = _appForegrounds.asSharedFlow()

    /**
     * Where the app is opening the paywall from — `home`, `settings`, `download_limit`… Set it right before
     * showing the paywall; it rides on every event of THAT paywall as `trigger`, so the funnel shows which
     * placement sells, and is consumed when the paywall opens (set it again for the next one). Null falls back
     * to how the SDK presented it ([PaywallPresentation.Shown.Trigger]) or `direct`.
     */
    var paywallPlacement: String? = null

    private val _exitSurvey = MutableStateFlow<ExitSurveyConfig?>(null)

    /**
     * The tenant's exit survey from the latest `/config` (null until fetched, or when the tenant has none). The
     * paywall shows it when a buyer closes without buying, at most once per [ExitSurveyConfig.capDays].
     */
    val exitSurvey: StateFlow<ExitSurveyConfig?> = _exitSurvey.asStateFlow()

    /**
     * The win-back offer the buyer claimed from the exit survey, applied to their next checkout on every lane:
     * the web checkout sends its id, the Play purchase uses its Play offer id, StoreKit its signed offer. Set
     * by the paywall when the buyer taps "Claim"; cleared after a purchase or when it expires.
     */
    var activeWinbackOffer: WinbackOffer? = null

    /** The A/B experiment variant this device is in, from the last applied config; tagged onto paywall events. */
    var activeExperiment: com.mobilebytelabs.paycraft.config.ExperimentAssignment? = null
        private set

    /**
     * Sends the buyer's exit-survey answer and returns what they get: an [WinbackResult.Offer], the tenant's
     * [WinbackResult.Message], or [WinbackResult.None]. Never throws; offline or unconfigured → None. On iOS
     * it sends the purchase's appAccountToken so the server can sign an App Store promotional offer for it.
     */
    suspend fun answerExitSurvey(reasonCode: String, step: String, sku: String?, freeText: String?): WinbackResult {
        val key = apiKey ?: return WinbackResult.None
        if (!isConfigured || backend is PayCraftBackend.Mock) return WinbackResult.None
        return runCatching {
            val platform = runCatching { PlatformInfo.platform.lowercase() }.getOrDefault("")
            var body = PayCraftContract.winbackBody(
                key,
                deviceId,
                DeviceTokenStore.getToken(),
                reasonCode,
                step,
                platform,
                sku,
                freeText,
            )
            // This app follows the plan the server moves an offer to (the offer's `sku`): an annual buyer can be
            // offered a monthly-only discount. Older apps don't send it and get no offer their plan can't carry.
            body = JsonObject(body + ("planSwitch" to JsonPrimitive(true)))
            if (platform == "ios") {
                val appUserId = billingManager?.userEmail?.value?.trim()?.lowercase()?.ifBlank { null } ?: deviceId
                body = JsonObject(body + ("appAccountToken" to JsonPrimitive(storeAppAccountToken(appUserId))))
            }
            val response: HttpResponse = configHttpClient().post(
                PayCraftContract.winbackUrl(backend.supabaseUrl, key),
            ) {
                PayCraftContract.headers(
                    anonKey = backend.supabaseAnonKey,
                    platform = platform,
                    mode = if (mode == Mode.Test) "test" else "live",
                    json = true,
                ).forEach { (name, value) -> header(name, value) }
                setBody(body.toString())
            }
            if (!response.status.isSuccess()) {
                WinbackResult.None
            } else {
                PayCraftContract.decodeWinback(
                    response.body(),
                    sku,
                )
            }
        }.getOrDefault(WinbackResult.None)
    }

    /** Whether the exit survey may be shown now (on, not premium, outside its cap window). */
    val exitSurveyGate: ExitSurveyGate by lazy { ExitSurveyGate(platformSettings()) }

    /** Forward PayCraft's paywall events to the app's analytics (e.g. Firebase / GA4). Null = not forwarded. */
    var analyticsListener: PayCraftAnalyticsListener?
        get() = analytics.listener
        set(value) {
            analytics.listener = value
        }

    private val attributionIds by lazy { AttributionIdsSync(send = ::postAttributionIds) }

    /**
     * The app's ad/analytics ids for this device — `FirebaseAnalytics.getAppInstanceId()` and
     * `AppsFlyerLib.getAppsFlyerUID()`. PayCraft's server then forwards this buyer's verified purchase,
     * trial start, renewal and refund to the GA4 / AppsFlyer credentials set on the dashboard, so ad
     * campaigns see buyers and renewals (which the SDK alone never sees). Call whenever an id is known;
     * a null keeps the one already set. Sent once the device is registered; never throws.
     */
    fun setAttributionIds(firebaseAppInstanceId: String? = null, appsFlyerId: String? = null) {
        attributionIds.set(firebaseAppInstanceId, appsFlyerId)
        flushAttributionIds()
    }

    /** Delivers pending ids, waiting up to a minute for the device token on first launch. */
    private fun flushAttributionIds() {
        applicationScope.launch {
            repeat(12) {
                if (attributionIds.flush(DeviceTokenStore.getToken())) return@launch
                delay(5_000)
            }
        }
    }

    private suspend fun postAttributionIds(
        token: String,
        firebaseAppInstanceId: String?,
        appsFlyerId: String?,
    ): Boolean {
        val key = apiKey ?: return false
        if (!isConfigured) return false
        if (backend is PayCraftBackend.Mock) return true // nothing to deliver to
        return configHttpClient().post("${backend.supabaseUrl}/functions/v1/attribution-ids") {
            PayCraftContract.headers(
                anonKey = backend.supabaseAnonKey,
                platform = runCatching { PlatformInfo.platform.lowercase() }.getOrDefault(""),
                mode = if (mode == Mode.Test) "test" else "live",
                json = true,
            ).forEach { (name, value) -> header(name, value) }
            setBody(AttributionIdsSync.body(key, token, firebaseAppInstanceId, appsFlyerId).toString())
        }.status.isSuccess()
    }

    /**
     * Delivers one batch to the `events` ingest. Returns normally only when it was stored; a refusal the server
     * explained (4xx) throws [PayCraftAnalytics.Rejected] so the queue drops it instead of retrying forever, and
     * anything else (offline, 429, 5xx) throws so the queue retries it with backoff (D14).
     */
    private suspend fun postEvents(batch: List<PayCraftEvent>) {
        val key = apiKey ?: return
        if (!isConfigured || backend is PayCraftBackend.Mock) return
        val response = configHttpClient().post(PayCraftContract.eventsUrl(backend.supabaseUrl, key)) {
            PayCraftContract.headers(
                anonKey = backend.supabaseAnonKey,
                platform = runCatching { PlatformInfo.platform.lowercase() }.getOrDefault(""),
                mode = if (mode == Mode.Test) "test" else "live",
                json = true,
            ).forEach { (name, value) -> header(name, value) }
            setBody(
                PayCraftContract.eventsBody(
                    key,
                    deviceId,
                    DeviceTokenStore.getToken(),
                    batch,
                    appVersion = resolvedAppVersion(),
                ).toString(),
            )
        }
        val status = response.status.value
        if (response.status.isSuccess()) return
        if (status in 400..499 && status != 429) {
            val body = runCatching { response.body<String>() }.getOrDefault("")
            val refused = runCatching {
                val o = Json.parseToJsonElement(body) as? JsonObject
                val name = (o?.get("name") as? JsonPrimitive)?.takeIf { it.isString }?.content
                name.takeIf { (o?.get("error") as? JsonPrimitive)?.content == "unknown_event" }
            }.getOrNull()
            throw PayCraftAnalytics.Rejected(unknownEventName = refused)
        }
        error("events ingest HTTP $status")
    }

    /**
     * Resolved test/live mode. **The SDK owns this decision — a host app supplies ONE key.**
     *
     * Debug build → [Mode.Test]; release build → [Mode.Live]. That is the rule, and it holds with
     * no configuration: `PlatformInfo.isDebugBuild` reads the HOST application's debuggable flag,
     * so the same artifact behaves correctly in both build types.
     *
     * This replaces deriving mode from a `pk_test_`/`pk_live_` prefix, which required each consumer
     * to provision, store and select between TWO keys and to re-implement the build-type branch
     * themselves. Every host that did so could disagree with the SDK — cappy carried
     * `PAYCRAFT_API_KEY_TEST`, `PAYCRAFT_API_KEY_LIVE` and a `PAYCRAFT_USE_TEST_BILLING` opt-in to
     * express exactly this rule, and still shipped `pk_live_` in its debug builds because the
     * opt-in was never set. One key in, the SDK decides.
     *
     * Resolution order:
     *   1. [InitOptions.modeOverride] — an explicit choice always wins (e.g. exercising the live
     *      checkout from a debug build, or forcing a mode on JVM/web where no signal exists)
     *   2. the host build type
     *
     * **The key prefix is NOT consulted.** It used to be step 2, honoured so legacy two-key apps
     * kept working — and that single line was the bug. A mode-pinning prefix SHORT-CIRCUITS the
     * build-type rule, so an app shipping its one `pk_live_…` key resolved LIVE in debug builds and
     * could take real money in development. Measured on production 2026-10-08: ALL NINE tenants
     * held `pk_live_`-prefixed keys, so every consumer app had this defect, cappy included.
     *
     * Removing the step fixes all of them at once and needs no key rotation — which matters,
     * because rotating a publishable key invalidates it for every already-released build. The
     * prefix is now cosmetic: a `pk_test_…`, `pk_live_…` or bare `pk_…` key all behave identically,
     * which is what "one key per app" has to mean to be true. An app that genuinely wants live
     * billing from a debug build states so with [InitOptions.modeOverride] — explicitly, at the
     * call site, instead of implicitly through a credential's spelling.
     *
     * Never [Mode.Unknown] once configured: an unrecognised key on a release build is LIVE, for the
     * same reason [PlatformInfo.isDebugBuild] defaults that way — a silent test-mode checkout
     * charges nobody and nothing surfaces the loss.
     */
    val mode: Mode get() {
        initOptions.modeOverride?.let { return it }
        return when {
            apiKey.isNullOrBlank() -> Mode.Unknown

            // ONE signal, shared with key selection in [initialize], so the credential and the
            // reported mode cannot disagree. BuildKind.Unknown resolves Live deliberately: a silent
            // test-mode checkout charges nobody and the revenue loss is invisible, whereas a wrong
            // Live is caught the first time anyone sees a real charge.
            PlatformInfo.buildKind == BuildKind.Debug -> Mode.Test

            else -> Mode.Live
        }
    }

    /** Test/live duality of this PayCraft instance. */
    enum class Mode { Test, Live, Unknown }

    /** [mode] as the `x-paycraft-mode` header spells it. */
    internal fun modeWire(): String = if (mode == Mode.Test) "test" else "live"

    /** Long-lived scope for the SDK's background work — currently just the cloud SuiteConfig fetch. */
    private val applicationScope = payCraftScope()
    private var configFetchJob: Job? = null
    private var initOptions: InitOptions = InitOptions()

    private var _activeCountry: String = CurrencyResolver.DEFAULT_COUNTRY
    private var _activeCurrency: String = CurrencyResolver.FALLBACK_CURRENCY

    // ─── Phase-4 monetization-mode state (AC-9..AC-12) ───────────────────────

    /** The host-supplied init-flag — kept so a fresh SuiteConfig can be re-resolved against it. */
    private var initialMonetizationMode: MonetizationMode = MonetizationMode.AdSupported

    /**
     * The RESOLVED monetization mode = [MonetizationModeResolver.resolve] over
     * ([initialMonetizationMode], [suiteConfig]?.mode). Updated once at
     * [initialize] with a null cloud value, then re-resolved every time
     * [applySuiteConfig] lands a fresh SuiteConfig so a dashboard flip
     * propagates without a host rebuild (AC-9, config-wins precedence).
     */
    private var resolvedMonetizationMode: MonetizationMode = MonetizationMode.AdSupported

    /**
     * The resolved monetization policy in effect (config-wins over init flag).
     * Hosts read this to reason about mode-dependent behaviour (e.g. skip an
     * ad-scheduling scheduler when [MonetizationMode.TrialManaged]).
     */
    val monetizationMode: MonetizationMode get() = resolvedMonetizationMode

    /**
     * Ad-free entitlement flag (AC-12). Mirrors the buyer's subscription status —
     * true when premium/paying, false otherwise. Hosts in
     * [MonetizationMode.AdSupported] mode read this to gate ad rendering; the flag
     * is a re-exported [AdFreeEntitlement.isAdFree] so a single subscription
     * refresh updates every observer atomically.
     */
    val isAdFree: StateFlow<Boolean> get() = AdFreeEntitlement.isAdFree

    private val _paywallPresentation = MutableStateFlow<PaywallPresentation>(PaywallPresentation.Hidden)

    /**
     * Reactive paywall-presentation request signal (AC-10, AC-11). Hosts observe
     * this StateFlow and render [com.mobilebytelabs.paycraft.ui.PayCraftPaywallComposable]
     * (typically inside a modal sheet) when the value is
     * [PaywallPresentation.Shown]; on dismiss the host calls [dismissPaywall] to
     * reset to [PaywallPresentation.Hidden]. Because the SDK is Compose-multiplatform
     * with no UIKit-style modal primitive in commonMain, this observer pattern is
     * the idiom that works across every KMP target.
     */
    val paywallPresentation: StateFlow<PaywallPresentation> = _paywallPresentation.asStateFlow()

    /**
     * The internal billing engine. **NOT public API** — inject
     * [com.mobilebytelabs.paycraft.repository.PayCraftRepository] instead.
     *
     * ```kotlin
     * // HEADLESS integration — observe the facade, drive checkout from your own UI:
     * class MyViewModel(private val billing: PayCraftRepository) : ViewModel() {
     *     val state = billing.billingState
     *     fun upgrade(plan: BillingPlan) = billing.checkout(plan)
     *     fun signIn(email: String) = billing.logIn(email)
     * }
     * ```
     *
     * ## Why this is internal
     *
     * It was public, and the one thing consumers actually used it for was a one-line identity bind
     * (`PayCraft.billingManager?.logIn(email)` — the single usage across every consumer, measured
     * 2026-10-16). To get that, a host was handed the whole engine: purchase launching, device
     * transfer, OAuth, revocation. Nothing stopped a feature module calling
     * `purchaseViaPlayBilling` directly and bypassing lane resolution, or `revokeCurrentDevice`
     * outside the conflict flow the SDK's own UI owns.
     *
     * Every capability a consumer legitimately reached for is on [PayCraftRepository] —
     * `logIn` / `logOut` / `userEmail` / `loginWithOAuth` / `checkTrialEligibility` /
     * `subscriptionActivated`. The device-transfer trio stays here because the SDK's
     * device-conflict UI is the only correct caller.
     *
     * Null until [initialize] has run (the Koin graph isn't up yet).
     */
    internal val billingManager: BillingManager?
        get() = KoinPlatform.getKoinOrNull()?.getOrNull<BillingManager>()

    private val _consumerIdentity = MutableStateFlow<ConsumerIdentityLink?>(null)

    /** The consumer-session link bound by [useConsumerAuth]; null until an app binds its sign-in. */
    val consumerIdentity: StateFlow<ConsumerIdentityLink?> = _consumerIdentity.asStateFlow()

    /**
     * Signs buyers in through the APP's own Supabase (PLAN paycraft-consumer-supabase-identity). Call once,
     * after [initialize], with the app's sign-in — `cmp-paycraft` adapts a kmp-supabase-auth client
     * (`PayCraft.useConsumerAuth(kmpSupabaseAuthClient)`). From then on a signed-in app user is linked to
     * PayCraft silently (`identity-verify`), sign-out unlinks, and PayCraft's sign-in buttons drive the app's
     * sign-in. The tenant must carry `auth_issuer_url`; without it the link reports
     * [ConsumerLinkFailure.NotConfigured].
     */
    fun useConsumerAuth(auth: ConsumerAuth) {
        check(isConfigured) { "PayCraft.initialize must run before useConsumerAuth" }
        if (_consumerIdentity.value != null) return
        val koin = KoinPlatform.getKoin()
        val billing = koin.get<BillingManager>()
        val verifier = ConsumerSessionVerifier(koin.get(), backend, apiKey)
        val link = ConsumerIdentityLink(
            auth = auth,
            register = { email ->
                billing.onVerifiedSignIn(email)
                markIdentityVerified()
                DeviceTokenStore.getToken()
            },
            verify = { access, device ->
                verifier.verify(access, device, PlatformInfo.platform, PlatformInfo.deviceName)
            },
            onLinked = { billing.refreshStatus(force = true) },
            onUnlinked = { billing.logOut() },
            scope = payCraftScope(),
        )
        _consumerIdentity.value = link
        link.start()
    }

    /** Platform foreground signal (Android: first Activity started after all were stopped). */
    internal fun onAppForegrounded() {
        if (!isConfigured) return
        // Runs on the main thread from an Activity lifecycle / UIKit callback: a throw here (e.g. a
        // Koin definition that fails to construct) would crash the host on every app resume.
        try {
            _appForegrounds.tryEmit(Unit)
            billingManager?.onAppForegrounded()
            // A browser sign-in (D2) completes in the browser; the app learns the result on return.
            KoinPlatform.getKoinOrNull()?.getOrNull<VerifiedSignIn>()?.onForeground()
            // A device that registered (or re-registered) since the ids were set gets them now.
            flushAttributionIds()
        } catch (e: Exception) {
            PayCraftLogger.onError("onAppForegrounded", e.message)
        }
    }

    /**
     * The purchasable plans for HEADLESS integration (mode 2) — rebuilt from the
     * dashboard config + resolved native-store prices. Empty until the first
     * SuiteConfig fetch resolves (collect [suiteConfigFlow] to recompose when it
     * lands). Pass one of these to [checkout].
     */
    val plans: List<BillingPlan> get() = config?.plans ?: emptyList()

    /**
     * The subscription-ish half of [plans] — everything a PAYWALL may offer.
     *
     * [plans] is the whole catalogue (that is what [products] subsets for the store), so once
     * consumables started reaching it the paywall surfaces had to say which half they meant. They
     * pick by RANK — `minByOrNull` for the cheapest, `maxByOrNull` for the top tier — and rank is
     * just catalogue order, so an unfiltered pick could render "300 Ripples" as the upgrade a free
     * user is offered. A coin pack is not an upgrade path.
     *
     * Lifetime and one_time unlocks STAY: they are real entitlements a paywall legitimately sells,
     * and they were in this list before. Only consumables leave.
     */
    public val subscriptionPlans: List<BillingPlan> get() = plans.filterNot { it.isConsumable }

    /**
     * The non-subscription catalogue — consumable packs and one-time unlocks.
     *
     * Deliberately EXCLUDES subscription and trial plans (they belong to the paywall): a store that
     * lists a plan beside a coin pack invites a user to "buy" a subscription they may already hold,
     * and the two are bought through different flows.
     *
     * Derived from the same [plans] the paywall renders rather than a second fetch, so the two
     * surfaces can never quote different prices for one sku.
     */
    val products: List<BillingPlan>
        get() = plans.filter { it.isConsumable || it.interval == "lifetime" }

    /**
     * The native store's OWN localized price per plan sku (Play `formattedPrice` / StoreKit
     * `displayPrice`), resolved after products load on native billing lanes. When present it is
     * the truth the store charges and OVERRIDES the cloud `/config` price for the paywall + the
     * per-plan currency (fixes an India buyer seeing GBP instead of the store's ₹799). Empty on
     * web-checkout platforms and until the async native-price fetch completes → cloud price is used.
     */
    private var nativePricesBySku: Map<String, NativeDisplayPrice> = emptyMap()

    /** Last applied SuiteConfig — kept so a late native-price fetch can rebuild + re-emit plans. */
    private var currentSuite: SuiteConfig? = null

    /**
     * THE single resolved billing region — the one (country, currency) the whole paywall uses:
     * the displayed price AND every payment provider's checkout link read this, so a provider
     * can never silently route a different currency than the one shown.
     *
     * Country is decided once at [initialize] (order: [InitOptions.localeOverride] → device
     * region [com.mobilebytelabs.paycraft.platform.PlatformInfo.country] → cloud
     * [com.mobilebytelabs.paycraft.config.SuiteConfig.locale] → "US"). Currency is the one the
     * cloud resolved for that locale (uniform across products). Prefer this over reasoning
     * about currency per-plan or per-provider.
     */
    val activeRegion: ResolvedRegion get() = ResolvedRegion(_activeCountry, _activeCurrency)

    /** ISO 3166-1 alpha-2 country driving price/currency resolution. See [activeRegion]. */
    val activeCountry: String get() = _activeCountry

    /** ISO 4217 currency the displayed price + every provider checkout share. See [activeRegion]. */
    val activeCurrency: String get() = _activeCurrency

    /**
     * Boot the SDK with a publishable PayCraft API key.
     *
     * @param apiKey   The ONE publishable key from your PayCraft dashboard (`pk_…`). Mode is not
     *                 encoded in it — see [mode], which resolves mode from the build type and
     *                 never reads the prefix. A `pk_test_…`/`pk_live_…` spelling is accepted and
     *                 carries no meaning. A `sk_…` secret key is refused.
     * @param backend  Where to fetch SuiteConfig — defaults to PayCraft Cloud. Self-hosted
     *                 customers pass [PayCraftBackend.SelfHosted]; test code passes
     *                 [PayCraftBackend.Mock] with a static [SuiteConfig].
     * @param options  Optional locale override, cache-skip, and debug logging toggle.
     * @param mode     The default monetization policy (AC-9). [MonetizationMode.AdSupported]
     *                 keeps the paywall manual/contextual and exposes [isAdFree] for host
     *                 ad-gating; [MonetizationMode.TrialManaged] auto-presents the paywall
     *                 on [onAppOpen] while a trial is active or just ended. Overridable by
     *                 cloud [SuiteConfig.mode] — cloud wins when present (same precedence as
     *                 the theme pipeline). Trailing param with a default so every existing
     *                 caller (positional or named) keeps compiling unchanged.
     * @param testApiKey  OPTIONAL second publishable key, used INSTEAD of [apiKey] on a debug
     *                 build. Pass both when your dashboard issues a test/live pair and you want
     *                 debug builds on the test credential; pass only [apiKey] for one key per app.
     *
     *                 **The SDK does the choosing, deliberately.** A host that selected between
     *                 two keys itself is the anti-pattern this replaces — cappy carried
     *                 `PAYCRAFT_API_KEY_TEST` + `PAYCRAFT_API_KEY_LIVE` + a `USE_TEST_BILLING`
     *                 opt-in to express exactly this rule, the opt-in was never set, and its debug
     *                 builds shipped the LIVE key. Handing both keys to [initialize] keeps the one
     *                 decision in the one place that already knows the build type, and keeps key
     *                 choice and [mode] in agreement by construction — they read the same signal.
     *
     *                 Selection is build-type only; [InitOptions.modeOverride] does NOT re-point it
     *                 (it overrides the reported mode, not which credential identifies the tenant).
     * @param appVersion  OPTIONAL — your app's version name, for desktop and web, where the platform reports none.
     *                 Every event then carries it (`app_version`), so the dashboard compares releases. Android and
     *                 iOS read it from the app itself and ignore this.
     */
    fun initialize(
        apiKey: String,
        backend: PayCraftBackend = PayCraftBackend.Cloud,
        options: InitOptions = InitOptions(),
        mode: MonetizationMode = MonetizationMode.AdSupported,
        testApiKey: String? = null,
        appVersion: String? = null,
    ) {
        // ANY publishable key. Under the one-key-per-app model the prefix no longer carries mode —
        // [mode] resolves that from the build type (or [InitOptions.modeOverride]) — so a plain
        // `pk_…` is the norm; a `pk_test_`/`pk_live_` spelling is accepted but inert.
        //
        // This guard used to demand `pk_test_` or `pk_live_`, which left the one-key migration
        // HALF-LANDED: [isConfigured] and [mode] were rewritten to accept and interpret a plain
        // `pk_…`, but nothing could get such a key past this line, so both of those paths were
        // dead code and a correctly-provisioned one-key app crashed at boot.
        //
        // Still rejected, and this is the half that matters: a SECRET key. (Other non-publishable
        // values — blank, garbage — boot UNCONFIGURED instead; see below.) A `sk_…` secret key reaching client source is the leak [KEY_TIERING] exists to prevent, and
        // it fails loudly here rather than shipping in a binary.
        //
        // A `pk_YOUR…` template placeholder now PASSES this guard and is caught one level up by
        // [isConfigured], which reports the app unconfigured so the SDK serves a Free entitlement
        // instead of throwing — the documented graceful path for a host that wires billing
        // unconditionally. That placeholder branch in [isConfigured] was unreachable while this
        // guard threw first.
        // Resolve which of the (up to two) keys this build uses BEFORE validating, so the guard
        // checks the credential that will actually be sent rather than whichever one was passed
        // first. A blank testApiKey is treated as absent — an unprovisioned field in a generated
        // build config arrives as "" far more often than as null, and falling through to the live
        // key is the safe reading of "no test key configured".
        val usingTestKey = !testApiKey.isNullOrBlank() && PlatformInfo.buildKind == BuildKind.Debug
        val effectiveApiKey = if (usingTestKey) testApiKey.orEmpty() else apiKey

        // A SECRET key still throws: that is a leak, and refusing to boot is the point.
        require(!effectiveApiKey.startsWith("sk_") || backend is PayCraftBackend.Mock) {
            "apiKey must be a PayCraft publishable key (pk_…); got a secret key (sk_…)"
        }
        // Anything else that is not publishable — overwhelmingly a BLANK key from a release build
        // config whose secret was never injected — must NOT crash the host. This used to be a
        // `require`, and because `payCraft(...)` initializes inside an eager Koin singleton the
        // throw landed in Application.onCreate: reels-downloader v43 shipped to Play with an empty
        // live key and crashed on every launch. Unconfigured is the documented graceful state
        // ([isConfigured] false → Free entitlement), so log loudly and boot into it instead.
        if (!effectiveApiKey.startsWith("pk_") && backend !is PayCraftBackend.Mock) {
            runCatching {
                PayCraftLogger.onError(
                    "initialize",
                    "apiKey is not a PayCraft publishable key (pk_…)" +
                        (if (effectiveApiKey.isBlank()) " — it is BLANK" else "") +
                        "; PayCraft is UNCONFIGURED and serves a Free entitlement. " +
                        "Check that the release build config injects the key.",
                )
            }
        }
        // The case that hid the reels crash: debug builds run on testApiKey, so a blank LIVE key is
        // invisible until the release build reaches users. Say so while it is still a dev build.
        if (usingTestKey && !apiKey.startsWith("pk_") && backend !is PayCraftBackend.Mock) {
            runCatching {
                PayCraftLogger.onError(
                    "initialize",
                    "using testApiKey, but apiKey (the LIVE key) is not publishable" +
                        (if (apiKey.isBlank()) " — it is BLANK" else "") +
                        ". RELEASE builds will run UNCONFIGURED (Free only).",
                )
            }
        }
        this.apiKey = effectiveApiKey
        this.hostAppVersion = appVersion?.takeIf { it.isNotBlank() }
        this.backend = backend
        this.initOptions = options
        // Capture the init-flag AND resolve against whatever SuiteConfig the previous
        // process/session left in _suiteConfigFlow (usually null at cold start; a cached
        // config in the same process re-boot wins immediately). applySuiteConfig() will
        // re-resolve every subsequent fresh config landing, so a dashboard flip mid-run
        // takes effect on the next cloud fetch without waiting for the next initialize().
        this.initialMonetizationMode = mode
        this.resolvedMonetizationMode = MonetizationModeResolver.resolve(mode, _suiteConfigFlow.value?.mode)
        // Reset the presentation signal to Hidden — a stale Shown from the previous
        // process boot would otherwise pop the paywall back up before the host had
        // a chance to observe. onAppOpen()/presentPaywall() will re-emit as needed.
        _paywallPresentation.value = PaywallPresentation.Hidden
        // Do NOT reset SessionDebounce here — initialize() may be called multiple times
        // in an SDK re-init flow (rare, but supported for testing), and the once-per-
        // session semantics must survive across those re-inits so the buyer doesn't see
        // the auto-present paywall twice in one process. Debounce clears only on process
        // death (the natural session boundary) or explicitly via SessionDebounce test helpers.
        // Decide the billing country ONCE — the single deciding point that drives the /config
        // locale, the displayed price, and every provider's checkout currency. Override wins,
        // else the device region, else "US". The STORE STOREFRONT (the true billing region) is a
        // suspend read on the native client, so it can't be resolved here in the synchronous
        // initialize(); it is folded in at fetch time (see fetchAndApplySuiteConfig, where the
        // country is re-resolved with the storefront before the /config request). (PlatformInfo
        // reads can throw in odd test harnesses — same guard as the device fingerprint below.)
        this._activeCountry = CurrencyResolver.resolveCountry(
            override = options.localeOverride,
            storeStorefront = null,
            deviceCountry = runCatching { PlatformInfo.country }.getOrNull(),
            configLocale = null,
        )
        analytics.start(applicationScope) // idempotent; drains whatever was emitted before initialize
        PayCraftLogger.onInitialize(
            backendName = when (backend) {
                is PayCraftBackend.Cloud -> "cloud"
                is PayCraftBackend.SelfHosted -> "self-hosted:${backend.supabaseUrl}"
                is PayCraftBackend.Mock -> "mock"
            },
            apiKeyPrefix = apiKey.substringBefore('_', "?") + "_…",
            debug = options.debug,
        )
        // Eagerly log the resolved mode + device fingerprint for debug visibility.
        // Wrap in try/catch — fingerprint computation reads the Android Context
        // which is normally set by androidx-startup but may not be ready in
        // unusual test harnesses.
        runCatching {
            PayCraftLogger.onFlow(
                "initialize",
                "mode = $mode  build = ${PlatformInfo.buildKind} (${PlatformInfo.buildKindEvidence})  device_id = $deviceId",
            )
        }
        // LOUD on an indeterminate build kind. Silence is what let F35 live: the old code answered
        // "release" on every platform that could not tell, so a developer's desktop or web build
        // took the LIVE credential and nothing said so. An unknown verdict with two keys configured
        // means the test key can never be selected — worth one warning naming the missing evidence.
        if (PlatformInfo.buildKind == BuildKind.Unknown && !testApiKey.isNullOrBlank()) {
            runCatching {
                PayCraftLogger.onError(
                    "initialize",
                    "build kind is UNKNOWN (${PlatformInfo.buildKindEvidence}) but a testApiKey was " +
                        "supplied — falling back to the LIVE key, so the test key will NEVER be used " +
                        "on this platform. Pass InitOptions(modeOverride = …) to state the mode, or " +
                        "run on a platform whose build identity is readable (android/ios).",
                )
            }
        }
        if (backend is PayCraftBackend.Mock) {
            applySuiteConfig(backend.staticConfig)
        } else {
            // Populate a placeholder config synchronously so requireConfig()
            // never throws between initialize() and the async cloud fetch
            // completing. UI composables (PayCraftPlanBanner, paywalls) and Koin
            // singletons can read empty plans/benefits as a "loading" state
            // and react when applySuiteConfig() replaces them with the real
            // values from cloud.
            this.config = PayCraftConfig(
                supabaseUrl = backend.supabaseUrl,
                supabaseAnonKey = backend.supabaseAnonKey,
                provider = EmptyPaymentProvider,
                plans = emptyList(),
                benefits = emptyList(),
                supportEmail = "support@paycraft.mobilebytesensei.com",
                apiKey = apiKey,
                source = when (backend) {
                    is PayCraftBackend.Cloud -> ConfigSource.Cloud
                    is PayCraftBackend.SelfHosted -> ConfigSource.SelfHosted
                    is PayCraftBackend.Mock -> ConfigSource.Mock
                },
            )

            // Publish the last-known-good config from disk FIRST, synchronously. On repeat opens
            // the paywall Content branch then composes on its first frame and the skeleton never
            // appears; an offline launch still shows what the user could buy last time.
            //
            // This is what the SDK claimed to do and did not: the cache class existed but nothing
            // read or wrote it, so "warm cache" only ever held within a single process and every
            // first open of the day rendered the skeleton.
            applyCachedSuiteConfig()

            // Then revalidate from the backend's /config endpoint. Fire-and-forget — initialize()
            // returns immediately without awaiting the network round-trip; a genuinely cold cache
            // sees the layout-matched PaywallSkeleton exactly once until this republishes.
            configFetchJob?.cancel()
            configFetchJob = applicationScope.launch { prefetchProducts() }
        }
        // Re-sync the store whenever the app returns to the foreground (Google's onResume guidance;
        // the StoreKit twin on iOS). Idempotent per process.
        installForegroundObserver()
    }

    /**
     * Fire-and-forget products + config prefetch — the AC-8 warm-cache path. Called from
     * [initialize] inside an [applicationScope] launch so it never blocks initialize's return.
     * Writes through the existing SuiteConfig cache path so the paywall Content branch
     * renders on the first frame on repeat opens (no visible skeleton on warm cache).
     *
     * Public so hosts that want to explicitly warm the cache before opening the paywall
     * (a splash screen, a home-tab prefetch) can invoke it as a suspend function — the
     * initialize() call itself is fire-and-forget and never awaits this.
     */
    suspend fun prefetchProducts() {
        val key = apiKey ?: return
        // Unconfigured (blank / non-pk_ / placeholder key): nothing the backend would accept.
        if (!isConfigured || backend is PayCraftBackend.Mock) return
        fetchAndApplySuiteConfig(key, backend, initOptions)
    }

    /**
     * Force a fresh SuiteConfig fetch from the backend, bypassing any in-flight
     * job, and publish it through [suiteConfigFlow]. Call this to pick up a
     * dashboard change without waiting for the next cold launch — e.g. on app
     * foreground or a pull-to-refresh. No-op for [PayCraftBackend.Mock] and before
     * [initialize].
     */
    fun refreshConfig() {
        val key = apiKey ?: return
        // Unconfigured (blank / non-pk_ / placeholder key): nothing the backend would accept.
        if (!isConfigured || backend is PayCraftBackend.Mock) return
        configFetchJob?.cancel()
        configFetchJob = applicationScope.launch {
            fetchAndApplySuiteConfig(key, backend, initOptions)
        }
    }

    /**
     * Hit `backend.configUrl` for the SuiteConfig, decode, and publish via
     * [applySuiteConfig]. Inline HTTP fetch — bypasses [com.mobilebytelabs.paycraft.config.ConfigClient]
     * to avoid the [com.russhwolf.settings.Settings] dependency that needs a
     * platform-injected Context on Android. Persistent cache is a TODO once we
     * accept a Settings via initialize() options.
     */
    private suspend fun fetchAndApplySuiteConfig(apiKey: String, backend: PayCraftBackend, options: InitOptions) {
        val http = configHttpClient()
        try {
            // Re-resolve the country HERE (async fetch time), not the value cached in
            // initialize(). The Android Context that backs SIM-country detection is wired by
            // androidx-startup and — when the host starts Koin via koin-androidx-startup —
            // may not be ready during the synchronous initialize() call (startup ordering
            // race). Reading PlatformInfo.country at fetch time, after app init settles, picks
            // up the real billing region (e.g. an Indian SIM under an en-GB phone language).
            //
            // Prefer the STORE STOREFRONT over the device locale: the storefront is where the
            // user's Play/Apple payment account lives (the true billing region), so an India buyer
            // on an en-GB phone resolves to "IN" (₹) rather than "GB" (£). storefrontCountry() is a
            // native-store suspend read → null on web-checkout platforms, then device/cloud/US.
            val storefront = runCatching { nativeBillingClientOrNull()?.storefrontCountry() }.getOrNull()
            _activeCountry = CurrencyResolver.resolveCountry(
                override = options.localeOverride,
                storeStorefront = storefront,
                deviceCountry = runCatching { PlatformInfo.country }.getOrNull(),
                configLocale = null,
            )
            val locale = _activeCountry
            PayCraftLogger.onFlow(
                "loadConfig",
                "GET ${backend.configUrl}?apiKey=${apiKey.take(8)}…  mode=$mode  country=$locale",
            )
            // Supabase Edge Functions require an Authorization header by default
            // (verify_jwt=true at the platform level). Pass the backend's known
            // anon key — same value the SDK uses for the postgrest data plane.
            // Test/live duality is stated by the CLIENT — see [mode]. It used to be inferred
            // server-side from the apiKey prefix, which only works while every app ships two keys
            // and selects between them itself. One key per app, so the SDK sends what it resolved.
            val response: HttpResponse = http.get(backend.configUrl) {
                parameter("apiKey", apiKey)
                header("Accept-Language", "en-$locale")
                // anon key + platform + mode, exactly as cmp-paycraft-web sends them (PayCraftContract).
                // Platform drives per-platform provider ordering server-side (migration 075): the
                // `/config` edge function orders providers[] by the tenant's routing rule for this
                // platform, so [primaryProvider] is the tenant's intended provider per platform.
                // Mode: debug build → test, release → live, unless InitOptions.modeOverride says
                // otherwise; read for link selection only, never for authorisation.
                PayCraftContract.headers(
                    anonKey = backend.supabaseAnonKey,
                    platform = runCatching { PlatformInfo.platform.lowercase() }.getOrDefault(""),
                    mode = if (mode == Mode.Test) "test" else "live",
                    json = false,
                ).forEach { (name, value) -> header(name, value) }
            }
            if (!response.status.isSuccess()) {
                // Previously this logged "paywall stays in loading state" and bare-returned, which
                // is exactly what it said: _suiteConfigFlow was never written, so the composable's
                // `config == null` gate held PaywallSkeleton forever. Now the request falls through
                // the remaining layers and, whatever they yield, the UI is told what happened.
                PayCraftLogger.onError(
                    "loadConfig",
                    "cloud fetch HTTP ${response.status.value} — falling back through the resilience chain",
                )
                // A superseded (cancelled) refresh must not publish over the one that replaced it.
                currentCoroutineContext().ensureActive()
                fallBackThroughChain(
                    ConfigResult.Failed.Reason.HTTP_ERROR,
                    "HTTP ${response.status.value}",
                )
                return
            }
            val raw: String = response.body()
            _exitSurvey.value = PayCraftContract.decodeExitSurvey(raw)
            rememberNudgeConfig(raw)
            val cfg = suiteConfigJson.decodeFromString(SuiteConfig.serializer(), raw)
                .copy(fetchedAtEpochMillis = currentTimeMillis())
            // Fold the server's edge IP-geo (cfg.geoCountry) into the unified country resolution.
            // It beats the device locale but NOT the store storefront — recomputed here so a
            // web/desktop buyer (no storefront) resolves to the authoritative server country
            // instead of only the device locale. Pre-fetch resolution (above) had no server signal.
            _activeCountry = CurrencyResolver.resolveCountry(
                override = options.localeOverride,
                storeStorefront = storefront,
                deviceCountry = runCatching { PlatformInfo.country }.getOrNull(),
                configLocale = cfg.locale,
                serverGeo = cfg.geoCountry,
            )
            currentCoroutineContext().ensureActive()
            applySuiteConfig(cfg)
            _configResultFlow.value = ConfigResult.Fresh(cfg)
            // Persist for the NEXT cold start. Without this the "warm cache skips the skeleton"
            // path only held within a single process: every first open of the day showed the
            // skeleton, and a launch with no network rendered no products at all.
            configCacheOrNull()?.let { runCatching { it.write(cfg) } }
            PayCraftLogger.onFlow("loadConfig", "cloud fetch ok — ${cfg.products.size} products")
            // Now that products (and their store product ids) are loaded, ask the native store for
            // its OWN localized price per product and re-apply so the paywall shows the store truth
            // (e.g. ₹799 from the IN storefront) instead of the cloud /config price. No-op on
            // web-checkout platforms (WebCheckoutNativeBillingClient returns null).
            resolveAndApplyNativePrices(cfg)
        } catch (e: CancellationException) {
            throw e
        } catch (e: Throwable) {
            PayCraftLogger.onError("loadConfig", e.message)
            // A transport failure and a malformed payload need different words in the UI: one is
            // "you appear to be offline, try again", the other is "something is wrong on our side".
            // Offering retry for the second would be a lie.
            val reason = if (e is SerializationException) {
                ConfigResult.Failed.Reason.DECODE_ERROR
            } else {
                ConfigResult.Failed.Reason.OFFLINE
            }
            fallBackThroughChain(reason, e.message)
        }
        // NOTE: deliberately no http.close() here — the client is process-scoped and shared (see
        // [configHttpClient]). It is closed once, in [shutdown].
    }

    /**
     * The ONE HTTP client every config fetch uses.
     *
     * Previously each fetch built and tore down its own client. That was correct (it closed in a
     * `finally`) but wasteful: a fresh engine and connection pool per call, so no connection reuse
     * across fetches. Realtime made that matter — a config ping triggers a refetch, so an active
     * dashboard editing session churned one engine per save. Prefers the Koin singleton and falls
     * back to a locally-owned client for callers that fetch before the graph is up.
     */
    private fun configHttpClient(): HttpClient {
        KoinPlatform.getKoinOrNull()?.getOrNull<HttpClient>()?.let { return it }
        return ownedHttpClient ?: HttpClient {
            install(ContentNegotiation) {
                json(
                    Json {
                        ignoreUnknownKeys = true
                        explicitNulls = false
                        isLenient = true
                    },
                )
            }
        }.also { ownedHttpClient = it }
    }

    /** Non-null only when the SDK had to build its own client (Koin not yet available). */
    private var ownedHttpClient: HttpClient? = null

    /**
     * How long a config ping waits before refetching, so a burst of dashboard saves (each firing
     * its own broadcast) collapses into ONE fetch instead of N racing ones. Short enough that an
     * edit still feels live.
     */
    private const val CONFIG_PING_DEBOUNCE_MS = 400L

    /**
     * The persistent [ConfigCache], or null when no [com.russhwolf.settings.Settings] is available.
     *
     * `ConfigCache` shipped long before this and was never wired to anything — the inline fetch
     * carried a "persistent cache is a TODO" note and decoded straight into memory. So the SDK had
     * an offline story on paper and none in practice.
     */

    /**
     * Last successfully-resolved ConfigCache.
     *
     * The lookup goes through Koin, which is not guaranteed to be up at every moment this is
     * called — the graph may not have started yet at cold launch, and a host that tears it down
     * (or a test that stops it) makes a previously-working lookup start returning null. Losing the
     * reference means the resilience chain silently skips layer 2 and serves a bundled or built-in
     * paywall to a user whose own cached config was sitting right there.
     *
     * Holding the first successful resolution costs one reference and removes that whole class of
     * timing-dependent behaviour.
     */
    private var memoizedConfigCache: ConfigCache? = null

    private fun configCacheOrNull(): ConfigCache? {
        memoizedConfigCache?.let { return it }
        val resolved = runCatching { KoinPlatform.getKoinOrNull()?.getOrNull<ConfigCache>() }.getOrNull()
        if (resolved != null) memoizedConfigCache = resolved
        return resolved
    }

    /**
     * Publish the last-known-good config from disk, synchronously, before any network call.
     *
     * Turns a cold start into a warm one: the paywall renders real products on its first frame
     * instead of a skeleton, and an app launched with no connectivity still shows what the user
     * could buy last time. The cloud fetch continues in the background and republishes.
     *
     * Never overwrites a config already resolved this process — a live value always wins over disk.
     */
    /**
     * Layers 2 → 3 → 4 of the resilience chain, run when the network layer did not answer.
     *
     * Order is deliberate and each step is strictly weaker than the one before:
     *   2. PERSISTED CACHE — real data this user actually saw, possibly past its TTL.
     *   3. BUNDLED FALLBACK — real data the developer shipped, but never user-specific.
     *   4. BUILT-IN — no data; render a minimal purchasable surface so a paying user can still pay.
     *
     * If even layer 4 has nothing to price, the result is [ConfigResult.Failed] — terminal, and
     * carrying the reason so the UI can say something true rather than spin.
     *
     * This function must not throw. It runs on the failure path, and an exception here would strand
     * the very user it exists to rescue.
     */

    /**
     * Clears the resolved-config state so a test can exercise a cold chain.
     *
     * `internal`, so it is not part of the public SDK surface. It exists because PayCraft is an
     * `object`: `_suiteConfigFlow` survives between tests, and layer 4 legitimately answers
     * BuiltIn whenever ANY product is already known — which made the terminal Failed branch
     * unreachable in a suite rather than genuinely absent. Weakening the assertion instead would
     * have left the branch untested while looking green.
     */
    internal fun resetConfigStateForTesting() {
        // A previous test's fetch may still be running; left alive it publishes ITS result over this reset.
        configFetchJob?.cancel()
        configFetchJob = null
        _suiteConfigFlow.value = null
        _configResultFlow.value = ConfigResult.Loading
        memoizedConfigCache = null
    }

    private fun fallBackThroughChain(reason: ConfigResult.Failed.Reason, detail: String?) {
        // ── Layer 2: persisted cache ────────────────────────────────────────────────────────
        // NOTE this is NOT applyCachedSuiteConfig(): that one returns early when a config is
        // already present, because its job is a cold-start warm-up. Here we WANT the cache even if
        // something is loaded, since what is loaded may be the thing that just failed to refresh.
        val cached = runCatching { configCacheOrNull()?.read() }.getOrNull()
        if (cached != null && applyPersistedSuiteConfig(cached)) {
            // ConfigCache.read() signals expiry by handing back a copy with cacheTtlSeconds = 0.
            val stale = cached.cacheTtlSeconds == 0
            _configResultFlow.value = if (stale) {
                val ageSec = (currentTimeMillis() - cached.fetchedAtEpochMillis) / 1000
                PayCraftLogger.onFlow("loadConfig", "serving STALE cache — ${ageSec}s old")
                ConfigResult.Stale(cached, ageSec)
            } else {
                PayCraftLogger.onFlow("loadConfig", "serving cache — ${cached.products.size} products")
                ConfigResult.Cached(cached)
            }
            return
        }

        // ── Layer 3: bundled fallback shipped in the app binary ─────────────────────────────
        val bundledJson = runCatching { readBundledSuiteConfigJsonOrNull() }.getOrNull()
        if (!bundledJson.isNullOrBlank()) {
            val bundled = runCatching {
                suiteConfigJson.decodeFromString(SuiteConfig.serializer(), bundledJson)
            }.getOrNull()
            if (bundled != null && runCatching { applySuiteConfig(bundled) }.isSuccess) {
                _configResultFlow.value = ConfigResult.Bundled(bundled)
                PayCraftLogger.onFlow("loadConfig", "serving BUNDLED fallback — ${bundled.products.size} products")
                return
            }
            // A malformed bundled file is a developer error worth surfacing, but not worth
            // aborting the chain for — layer 4 still gives the user somewhere to go.
            PayCraftLogger.onError("loadConfig", "bundled fallback present but failed to decode")
        }

        // ── Layer 4: built-in ───────────────────────────────────────────────────────────────
        // Only honest when there is something purchasable to name. Otherwise the truthful answer
        // is Failed, and a paywall pretending to sell nothing would be worse than an error.
        val known = _suiteConfigFlow.value?.products.orEmpty()
        if (known.isNotEmpty()) {
            _configResultFlow.value = ConfigResult.BuiltIn
            PayCraftLogger.onFlow("loadConfig", "serving BUILT-IN paywall — ${known.size} known products")
            return
        }

        _configResultFlow.value = ConfigResult.Failed(reason, detail)
        PayCraftLogger.onError("loadConfig", "all resilience layers exhausted — $reason ${detail ?: ""}")
    }

    private fun applyCachedSuiteConfig() {
        if (_suiteConfigFlow.value != null) return
        val cached = configCacheOrNull()?.let { runCatching { it.read() }.getOrNull() } ?: return
        if (!applyPersistedSuiteConfig(cached)) return
        // Publish the layer as well as the data: a warm start from an EXPIRED cache still renders,
        // but the user should be told the prices may have moved rather than shown stale numbers as
        // though they were fresh. The in-flight refresh will overwrite this with Fresh if it lands.
        _configResultFlow.value = if (cached.cacheTtlSeconds == 0) {
            ConfigResult.Stale(cached, (currentTimeMillis() - cached.fetchedAtEpochMillis) / 1000)
        } else {
            ConfigResult.Cached(cached)
        }
        PayCraftLogger.onFlow(
            "loadConfig",
            "warm start from persisted cache — ${cached.products.size} products (revalidating)",
        )
    }

    /**
     * Apply a config read back from DISK; false (and the cache dropped) if applying it throws.
     *
     * A persisted config that decodes but cannot be applied is a crash LOOP, not a crash: the warm
     * start runs synchronously inside [initialize] — i.e. inside Application.onCreate for a host
     * that boots PayCraft from an eager Koin singleton — and the same bytes are read on every launch.
     * Dropping it costs one cold start; keeping it would brick the app until a reinstall.
     */
    private fun applyPersistedSuiteConfig(cached: SuiteConfig): Boolean = try {
        applySuiteConfig(cached)
        true
    } catch (e: Exception) {
        PayCraftLogger.onError("loadConfig", "persisted config could not be applied — dropping it: ${e.message}")
        runCatching { configCacheOrNull()?.clear() }
        false
    }

    /** The Koin-resolved native billing client (Play on Android / StoreKit2 on iOS), or null. */
    private fun nativeBillingClientOrNull(): NativeBillingClient? =
        runCatching { KoinPlatform.getKoinOrNull()?.getOrNull<NativeBillingClient>() }.getOrNull()

    /**
     * The store product id for [product] on the ACTIVE native lane — Play `play_product_id` on
     * Android, App Store `app_store_product_id` on iOS. Null on web-checkout platforms or when the
     * dashboard did not configure a native id (→ no native price, cloud price is used).
     */
    private fun storeProductIdFor(product: ProductDto): String? =
        // The server already resolved which provider this platform uses; a native store price is
        // only meaningful when that provider IS a native store.
        product.storeBinding
            ?.takeIf { it.provider == "google_play" || it.provider == "app_store" }
            ?.productId
            ?.takeIf { it.isNotBlank() }

    /**
     * Ask the native store for each product's OWN localized price (Play `formattedPrice` /
     * StoreKit `displayPrice`), keyed by plan sku, then re-apply the suite so the paywall re-emits
     * with the store truth (the USD/₹ the store will actually charge) instead of the cloud price.
     *
     * USD/cloud fallback is automatic: any product with no native id, or that the store can't
     * price (unresolved storefront/product), is simply absent from the map → [toBillingPlans]
     * keeps its cloud-resolved price (which already falls back to the USD base currency).
     */
    private suspend fun resolveAndApplyNativePrices(suite: SuiteConfig) {
        val client = nativeBillingClientOrNull() ?: return
        val prices = mutableMapOf<String, NativeDisplayPrice>()
        for (product in suite.products) {
            val storeProductId = storeProductIdFor(product) ?: continue
            val native = runCatching { client.nativeDisplayPrice(storeProductId) }.getOrNull() ?: continue
            prices[product.sku] = native
        }
        if (prices.isNotEmpty()) {
            nativePricesBySku = prices
            // Re-apply the SAME suite: rebuilds config.plans with native prices and re-emits the
            // flow so the collecting paywall ViewModel recomposes with the store-localized price.
            applySuiteConfig(suite)
            PayCraftLogger.onFlow("loadConfig", "native store prices applied for ${prices.size} products")
        }
    }

    /** The native store's localized price for a plan sku, if resolved. See [displayPrice] wiring. */
    internal fun nativePriceForSku(sku: String): NativeDisplayPrice? = nativePricesBySku[sku]

    /**
     * Empty PaymentProvider used as a placeholder when [config] is populated
     * synchronously by [initialize] before the async cloud fetch completes.
     * Calls into checkout/manage URLs throw clear errors — the UI should
     * gate those interactions on a non-empty [plans] list anyway.
     */
    private object EmptyPaymentProvider : com.mobilebytelabs.paycraft.provider.PaymentProvider {
        override val name: String = "loading"
        override fun getCheckoutUrl(plan: com.mobilebytelabs.paycraft.model.BillingPlan, email: String?): String =
            error("PayCraft cloud config not loaded yet — wait for plans to be fetched before checkout")
        override fun getManageUrl(email: String): String? = null
        override val webhookFunctionName: String = "none"
    }

    /** Apply a cloud-fetched [SuiteConfig] into the existing PayCraftConfig shape. */
    internal fun applySuiteConfig(served: SuiteConfig) {
        // The device's A/B variant (migration 206) is applied HERE, the one door every config passes through
        // (cloud, cache, bundled, native-price re-apply), so every paywall path sees the same variant. Idempotent:
        // re-applying an already-applied suite keeps the same variant and plans.
        val (suite, assignment) = runCatching { served.withExperimentAssigned(deviceId) }
            .getOrElse { served to null }
        activeExperiment = assignment
        // Resolve + assign `config` BEFORE emitting on the flow. The paywall ViewModel
        // collects suiteConfigFlow and re-reads PayCraft.config on each emission; if the
        // emit came first, the collector could run while `config` still held the previous
        // value (null on cold start) and drop the plans — and it would never re-fire,
        // because the StateFlow value wouldn't change again. Config-first ordering
        // guarantees every collector observes the freshly-resolved config.
        currentSuite = suite
        val resolved = suite.toPayCraftConfig(backend, apiKey, nativePricesBySku)
        this.config = resolved
        // The cloud resolved prices for the active locale; capture the single currency every
        // provider + the displayed price now share (uniform across products for a locale).
        _activeCurrency = CurrencyResolver.resolveCurrency(resolved.plans)
        // Config-wins precedence for the monetization mode (AC-9): whenever a fresh
        // SuiteConfig lands, re-resolve against the host-supplied init flag so a
        // dashboard flip ("ad_supported" ↔ "trial_managed") takes effect on the next
        // cloud fetch without a host rebuild. Null cloud value (no `mode` field in
        // this tenant's response yet) leaves the init flag in charge — additive/safe.
        resolvedMonetizationMode = MonetizationModeResolver.resolve(initialMonetizationMode, suite.mode)
        _suiteConfigFlow.value = suite
        PayCraftLogger.onSuiteConfigApplied(
            source = resolved.source.name,
            productCount = suite.products.size,
            providerCount = suite.providers.size,
            primaryProvider = suite.providers.firstOrNull()?.provider ?: "none",
            locale = suite.locale,
        )
        // The single resolved region every provider + the displayed price now share.
        PayCraftLogger.onFlow(
            "loadConfig",
            "active region → country=$_activeCountry currency=$_activeCurrency",
        )
        // Now that tenant_id is known, wire realtime push: a `config:{tenant}` ping
        // refetches /config (kills the cache-TTL lag), an `entitlement:{tenant}:{user}`
        // ping force-refreshes status. Additive over the existing TTL/foreground sync.
        startRealtime(suite.tenantId)
    }

    /**
     * Subscribe the SDK to its realtime broadcast channels (best-effort; failures
     * leave the TTL/foreground sync as the fallback). Idempotent — safe to call on
     * every config apply; the realtime client no-ops when already subscribed and
     * re-subscribes the entitlement channel when the buyer's identity changes.
     */
    private fun startRealtime(tenantId: String) {
        val realtime = realtimeOrNull() ?: return
        realtime.ensureConfigChannel(tenantId) {
            // Cancel first — refreshConfig() has always done this, the ping path never did, so a
            // burst of dashboard saves left parallel fetches racing to publish onto the same
            // StateFlow and the paywall could settle on the LOSER's (stale) payload.
            // The small debounce collapses that burst into one refetch.
            configFetchJob?.cancel()
            configFetchJob = applicationScope.launch {
                delay(CONFIG_PING_DEBOUNCE_MS)
                runCatching { prefetchProducts() }
            }
        }
        refreshRealtimeIdentity()
    }

    /**
     * (Re)bind the realtime ENTITLEMENT channel to the CURRENT buyer identity
     * (`email ?: deviceId`). Called on every config apply AND by [BillingManager]
     * whenever the identity changes — login (device-id → email) and logout
     * (email → device-id) — so an entitlement push always reaches the buyer's
     * channel. The realtime client removes the prior channel before subscribing
     * the new one, so the old user's pings stop after logout. No-op until a
     * SuiteConfig (hence tenant_id) has landed. Best-effort; failures leave the
     * TTL/foreground sync as the fallback.
     */
    /**
     * Force the realtime channels to rebuild — called on app foreground.
     *
     * Best-effort and safe to call when realtime was never started; the TTL/foreground sync
     * remains the fallback either way.
     */

    /**
     * Realtime is best-effort, but resolving it builds the Supabase client — and Koin's getOrNull
     * rethrows a definition that fails to CONSTRUCT. This runs inside [applySuiteConfig], i.e.
     * synchronously inside [initialize] on a warm start, so an unguarded resolution is a startup crash.
     */
    internal fun realtimeOrNull(): PayCraftRealtime? = try {
        // Mock is in-process: its `mock://` URL becomes wss://localhost, so a socket would only ever log
        // Connection refused. Nothing pushes to a Mock buyer — there is no channel to join.
        if (backend is PayCraftBackend.Mock) null else KoinPlatform.getKoinOrNull()?.getOrNull<PayCraftRealtime>()
    } catch (e: Exception) {
        PayCraftLogger.onError("realtime", "unavailable — TTL/foreground sync only: ${e.message}")
        null
    }

    internal fun resubscribeRealtime() {
        runCatching { realtimeOrNull()?.resubscribe() }
    }

    internal fun refreshRealtimeIdentity() {
        val tenantId = suiteConfig?.tenantId ?: return
        val koin = KoinPlatform.getKoinOrNull() ?: return
        val realtime = realtimeOrNull() ?: return
        applicationScope.launch {
            val email = runCatching { koin.getOrNull<PayCraftStore>()?.getEmail() }.getOrNull()
            val appUserId = email?.trim()?.lowercase()?.ifBlank { null } ?: deviceId
            val billing = koin.getOrNull<BillingManager>()
            realtime.ensureEntitlementChannel(tenantId, appUserId) {
                billing?.refreshStatus(force = true)
            }
        }
    }

    fun requireConfig(): PayCraftConfig = config ?: error("PayCraft.initialize(apiKey) must be called before use")

    /**
     * Coupons the customer has successfully applied this session.
     * Keyed by plan id (= product sku) so each plan can hold at most one coupon.
     * Populated by [setAppliedCoupon] — typically driven by the paywall's coupon
     * input field after a successful [com.mobilebytelabs.paycraft.network.CouponClient.validate].
     */
    internal val appliedCoupons: MutableMap<String, CouponDto> = mutableMapOf()

    /**
     * Record a coupon the customer just typed at the paywall. The next
     * [checkout] call for this plan will append the promotion code to the
     * provider's checkout URL (Stripe `prefilled_promo_code=…`).
     *
     * Pass `null` to clear. Recurring subscriptions DO NOT need re-validation —
     * Stripe attaches the Coupon to the Subscription itself and applies it per
     * the coupon's `duration` (once / repeating / forever) for every renewal.
     */
    fun setAppliedCoupon(planId: String, coupon: CouponDto?) {
        if (coupon == null) appliedCoupons.remove(planId) else appliedCoupons[planId] = coupon
    }

    /**
     * Does this plan's checkout URL have to be minted by the SERVER?
     *
     * True when the web lane has no static link to open: the binding names a PSP whose artifact is a
     * plan rather than a link (a Razorpay subscription), so only a per-customer call can produce a
     * URL. False for native store lanes (Play/StoreKit own the purchase) and for any product that
     * already has a payment link for the active currency.
     *
     * Asked BEFORE attempting checkout rather than inferred from a thrown exception — control flow
     * driven by a failure is how the old path ended up reporting "configure payment links" for a
     * product where no link can ever exist.
     */
    @PayCraftInternalApi
    fun requiresServerCheckout(plan: BillingPlan): Boolean {
        val binding = plan.storeBinding ?: return false
        return requiresServerCheckout(plan, providerIdFor(binding.provider))
    }

    /**
     * A `store_binding` names the routing METHOD (`stripe_card`, `razorpay_upi`); payment links are keyed by the
     * PROVIDER (`stripe`, `razorpay`). Looking the method up as a provider found no links for every Stripe-bound
     * product, which sent a plan WITH a payment link to the server lane — and, on a tree without an email field,
     * to an email prompt — instead of opening the link (PayCraft sample on iOS, 2026-12-04).
     */
    private fun providerIdFor(method: String): String =
        suiteConfig?.providers?.firstOrNull { method == it.provider || method.startsWith("${it.provider}_") }?.provider
            ?: method

    /**
     * [requiresServerCheckout] for the provider the BUYER picked in "Choose how to pay".
     *
     * The primary-binding check above answered only for the provider `/config` bound first, so a Razorpay pick
     * from the sheet went down the static-link path, found the empty link map a subscription plan always has,
     * and failed with the generic "Couldn't start checkout with that provider" (Reels Downloader iOS,
     * 2026-12-04). The question is per provider: whichever one is chosen, no static link means the server
     * mints the page.
     */
    @PayCraftInternalApi
    fun requiresServerCheckout(plan: BillingPlan, provider: String): Boolean {
        if (resolveCheckoutLane(PlatformInfo.platform, plan) !is CheckoutLane.Web) return false
        if (provider in NATIVE_STORES) return false
        return PayCraftContract.paymentLinks(suiteConfig, provider, plan.sku, test = mode == Mode.Test).isEmpty()
    }

    /**
     * The web providers that can charge [plan] in the currency the buyer is shown ([activeCurrency]): a payment
     * link in it, a Stripe price / Razorpay plan for it, or the one `/config` bound for this platform. This is
     * the "Choose how to pay" list — Razorpay plans exist only in INR, so a US buyer never sees Razorpay, and an
     * Indian buyer sees Stripe and Razorpay. Native stores never appear; the picker is a web-lane surface.
     */
    @PayCraftInternalApi
    fun providersForPlan(plan: BillingPlan): List<ProviderDto> {
        val suite = suiteConfig ?: return emptyList()
        val test = mode == Mode.Test
        val currency = activeCurrency.uppercase()
        val product = suite.products.firstOrNull { it.sku == plan.sku }
        val chargeable = product?.let { PayCraftContract.chargeableCurrencies(it, test) }.orEmpty()
        val bound = product?.storeBinding?.provider?.takeUnless { it in NATIVE_STORES }?.let(::providerIdFor)
        return suite.providers.filter { p ->
            p.provider !in NATIVE_STORES &&
                (
                    // The test-mode sandbox (SDK sandbox switch, part 4). `/config` lists it in
                    // `providers[]` ONLY in test mode, but it carries no payment links and no
                    // chargeable currency — it is a server-minted test checkout valid for any
                    // currency — so it would fail every clause below. Offer it whenever the config
                    // served it and we are in Test mode: that is what lets a debug build exercise
                    // checkout with no real provider attached. Ordered last by the server, so a real
                    // provider is still the default pick.
                    (p.provider == SANDBOX_PROVIDER && test) ||
                        p.provider == bound ||
                        PayCraftContract.paymentLinks(suite, p.provider, plan.sku, test).keys.any {
                            it.equals(currency, true)
                        } ||
                        currency in chargeable[p.provider].orEmpty()
                    )
        }
    }

    private val NATIVE_STORES = setOf("google_play", "app_store")

    /** The built-in test-payment provider `/config` serves in test mode (SDK sandbox switch, part 4). */
    private const val SANDBOX_PROVIDER = "sandbox"

    /**
     * Replaces the checkout-initiate call in tests: `(plan, email, provider) -> Result`. Null in production.
     */
    @PayCraftInternalApi
    var serverCheckoutOverride: (suspend (BillingPlan, String?, String?) -> CheckoutInitiateClient.Result)? = null

    /**
     * Ask the server for a customer-specific checkout URL.
     *
     * [email] is required by the providers this serves — Razorpay binds an auth link to a contact —
     * so a blank one is refused here rather than sent on to fail at the PSP. [provider] is the buyer's
     * pick from "Choose how to pay"; null lets the server use the one bound for the buyer's currency.
     */
    @PayCraftInternalApi
    suspend fun serverCheckoutUrl(
        plan: BillingPlan,
        email: String?,
        provider: String? = null,
    ): CheckoutInitiateClient.Result =
        serverCheckoutOverride?.invoke(plan, email, provider) ?: initiateServerCheckout(plan, email, provider)

    private suspend fun initiateServerCheckout(
        plan: BillingPlan,
        email: String?,
        provider: String?,
    ): CheckoutInitiateClient.Result {
        val key = apiKey
            ?: return CheckoutInitiateClient.Result.Error("PayCraft is not initialized with an API key")
        if (email.isNullOrBlank()) {
            return CheckoutInitiateClient.Result.Rejected(
                "An email address is needed to start this subscription.",
            )
        }
        // A claimed exit-survey offer rides on the server checkout (Stripe / Razorpay apply its discount). If the
        // server says it is no longer usable, drop it and check out at the normal price — never a dead end.
        val attemptId = attemptTracker.ensure(plan.sku)
        val offer = activeWinbackOffer?.takeIf { it.stripe || it.razorpay }
        if (offer != null) {
            val withOffer = checkoutInitiateClient.initiateWithOffer(
                apiKey = key,
                sku = plan.sku,
                email = email,
                currency = plan.currency.takeIf { it.isNotBlank() },
                offerId = offer.id,
                deviceRef = deviceId,
                attemptId = attemptId,
                provider = provider,
            )
            if (withOffer !is CheckoutInitiateClient.Result.Rejected ||
                !withOffer.message.contains("offer_not_usable")
            ) {
                return withOffer
            }
            activeWinbackOffer = null
        }
        return checkoutInitiateClient.initiate(
            apiKey = key,
            sku = plan.sku,
            email = email,
            currency = plan.currency.takeIf { it.isNotBlank() },
            attemptId = attemptId,
            provider = provider,
        )
    }

    private val checkoutInitiateClient: CheckoutInitiateClient by lazy {
        CheckoutInitiateClient(
            httpClient = HttpClient {
                install(ContentNegotiation) {
                    json(
                        Json {
                            ignoreUnknownKeys = true
                            explicitNulls = false
                        },
                    )
                }
            },
            backend = backend,
        )
    }

    private val couponClient: CouponClient by lazy {
        CouponClient(
            httpClient = HttpClient {
                install(ContentNegotiation) {
                    json(
                        Json {
                            ignoreUnknownKeys = true
                            explicitNulls = false
                        },
                    )
                }
            },
            backend = backend,
        )
    }

    /**
     * Validate a customer-typed promo code for the given plan.
     *
     * On success the resolved [CouponDto] is stashed in [appliedCoupons]
     * automatically — the very next [checkout] call appends the code to the
     * provider URL so Stripe (or Razorpay) applies the discount at the checkout
     * screen and persists it on the resulting Subscription for recurring renewals.
     *
     * Returns [CouponClient.Result.Ok], [Invalid] (no such code / expired /
     * doesn't apply to this product), or [Error] (network / config issues).
     */
    suspend fun applyCoupon(planId: String, code: String): CouponClient.Result {
        val suite =
            suiteConfig ?: return CouponClient.Result.Error("PayCraft.initialize() not finished — no SuiteConfig yet")
        val key = apiKey ?: return CouponClient.Result.Error("PayCraft.initialize(apiKey) was not called")
        val product = suite.products.firstOrNull { it.sku == planId }
            ?: return CouponClient.Result.Invalid("Plan $planId not found in cloud config")
        val result = couponClient.validate(apiKey = key, code = code, productId = product.id)
        if (result is CouponClient.Result.Ok) {
            setAppliedCoupon(planId, result.coupon)
        }
        return result
    }

    /**
     * Start checkout for [plan].
     *
     * Store-compliance routing (Payments policy): on **Android** for a **digital** product the
     * checkout transacts through **Google Play Billing** ([BillingManager.purchaseViaPlayBilling]),
     * and on **iOS/macOS** through **Apple StoreKit** ([BillingManager.purchaseViaStoreKit], Apple
     * Guideline 3.1.1) — it NEVER opens an external Stripe/Razorpay web payment page (the Play "leads
     * users to a payment method other than Google Play's billing system" / the Apple 3.1.1 "digital
     * subscription must use IAP" violations). On a platform with no native store (web/desktop) — or a
     * genuinely physical product — it keeps the existing web-link path. The lane is decided by
     * [resolveCheckoutLane], the single unit-tested decision point.
     */
    fun checkout(plan: BillingPlan, email: String? = null) {
        attemptTracker.ensure(plan.sku)
        when (val lane = resolveCheckoutLane(PlatformInfo.platform, plan)) {
            is CheckoutLane.Web -> {
                val baseUrl = requireConfig().provider.getCheckoutUrl(plan, email)
                val url = appendCouponParam(baseUrl, appliedCoupons[plan.id]?.code)
                openUrlReporting(url, plan.sku)
            }

            // NativePlay/NativeStoreKit/Misconfigured all delegate to the billing manager: it
            // purchases via the store lane, or (misconfigured product id) sets BillingState.Error
            // WITHOUT ever opening the browser — the anti-steering guarantee on both stores.
            is CheckoutLane.NativePlay,
            is CheckoutLane.NativeStoreKit,
            is CheckoutLane.Misconfigured,
            ->
                routeNativeDigital(plan, email, lane)
        }
    }

    /**
     * Checkout via a specific provider picked by the user in `ProviderBottomSheet`.
     * Used by the multi-provider flow; single-provider apps use [checkout] instead.
     *
     * Applies the SAME store-compliance routing as [checkout]: on Android+digital the purchase goes
     * through Google Play Billing and on iOS/macOS+digital through StoreKit — the provider pick is
     * irrelevant on a native store, never the web link.
     */
    @PayCraftInternalApi
    fun checkoutWithProvider(plan: BillingPlan, provider: ProviderDto, email: String? = null) {
        attemptTracker.ensure(plan.sku)
        when (val lane = resolveCheckoutLane(PlatformInfo.platform, plan)) {
            is CheckoutLane.Web -> {
                val adapter = SuiteProviderAdapter(provider)
                val baseUrl = adapter.getCheckoutUrl(plan, email)
                val url = appendCouponParam(baseUrl, appliedCoupons[plan.id]?.code)
                openUrlReporting(url, plan.sku)
            }

            is CheckoutLane.NativePlay,
            is CheckoutLane.NativeStoreKit,
            is CheckoutLane.Misconfigured,
            ->
                routeNativeDigital(plan, email, lane)
        }
    }

    /**
     * Hand a native digital checkout to the store's in-app billing via the Koin-resolved
     * [BillingManager] — Google Play Billing on Android ([BillingManager.purchaseViaPlayBilling]) or
     * StoreKit on iOS/macOS ([BillingManager.purchaseViaStoreKit], Apple Guideline 3.1.1). The
     * manager owns the billing-state flow the paywall observes (Loading → Success/Cancelled/Error) and
     * enforces the anti-steering guard (blank product id → error, never a browser fallback). A
     * [CheckoutLane.Misconfigured] is dispatched to the platform-appropriate lane so it fails closed
     * with the correct store message — never a web fallback.
     */
    private fun routeNativeDigital(plan: BillingPlan, email: String?, lane: CheckoutLane) {
        val billingManager = KoinPlatform.getKoinOrNull()?.getOrNull<BillingManager>()
        if (billingManager == null) {
            // No Koin graph (should never happen in a real app — the paywall itself is Koin-resolved).
            // Fail CLOSED: we deliberately do NOT open the browser here — that would be the exact
            // anti-steering violation we are preventing.
            //
            // THROW rather than return. A bare `return` made this the worst possible failure: the
            // store was never called, yet `checkout()` returned NORMALLY, so the caller's
            // `try/catch` saw no error, cleared `isSubmitting` and emitted `CheckoutLaunched`. The
            // paywall reported a launched checkout while nothing had happened — the buyer taps
            // Continue and the app does nothing, with only a log line to say why. Failing closed is
            // correct; failing closed SILENTLY while the caller reports success is not.
            //
            // PayCraftPaywallViewModel.onSubscribe already wraps this call and surfaces a throw as a
            // visible error state, so throwing is what makes the failure reach the buyer.
            val message = "native digital checkout for ${plan.id} but no BillingManager in the Koin graph — " +
                "load PayCraftModule + the platform billing module. Refusing web fallback (anti-steering)."
            PayCraftLogger.onError("checkout", message)
            error(message)
        }
        when (lane) {
            is CheckoutLane.NativePlay -> billingManager.purchaseViaPlayBilling(plan, email)

            is CheckoutLane.NativeStoreKit -> billingManager.purchaseViaStoreKit(plan, email)

            is CheckoutLane.Misconfigured -> {
                PayCraftLogger.onError("checkout", "${lane.reason} for plan ${plan.id} (native digital)")
                // Fail closed through the platform-appropriate lane so the anti-steering guard sets
                // BillingState.Error with the right store message — never a web fallback.
                val platform = PlatformInfo.platform
                if (platform.equals("ios", ignoreCase = true) || platform.equals("macos", ignoreCase = true)) {
                    billingManager.purchaseViaStoreKit(plan, email)
                } else {
                    billingManager.purchaseViaPlayBilling(plan, email)
                }
            }

            is CheckoutLane.Web -> Unit // unreachable — Web is handled by the caller's when-branch.
        }
    }

    /**
     * Append a Stripe/Razorpay-compatible promotion code parameter to a checkout
     * URL. Stripe Payment Links honour `prefilled_promo_code` when the link was
     * created with `allow_promotion_codes=true` (which PayCraft's product-sync
     * code does by default). Razorpay subscription links accept `?promotion=`
     * (best-effort; ignored if the offer isn't whitelisted).
     */
    private fun appendCouponParam(url: String, code: String?): String {
        if (code.isNullOrBlank()) return url
        val sep = if (url.contains('?')) '&' else '?'
        return "$url${sep}prefilled_promo_code=$code"
    }

    /**
     * Send the user to wherever THEIR subscription is actually managed.
     *
     * Resolution order, and both halves are load-bearing:
     *
     *  1. the provider's own portal (`provider.getManageUrl`) — Stripe's billing portal, Razorpay's
     *     dashboard. Needs [email] to identify the customer.
     *  2. failing that, the STORE's subscriptions page for the platform this build is running on.
     *
     * ## Why step 2 exists
     *
     * `getManageUrl` returns `null` for every native store, and correctly so: Play and the App
     * Store have no per-tenant portal to point at. But a store-billed subscriber still has to be
     * able to cancel, and before this fallback `manageSubscription` was simply a no-op for them —
     * the button did nothing. So every host filled the gap itself, and the first one to try it
     * hardcoded the Google Play URL for ALL platforms, which sent an iPhone subscriber to a page
     * that cannot show their subscription, from the one screen whose whole job is cancelling it
     * (measured on `mbs/cappy`, 2026-10-12).
     *
     * That is the reinvention this SDK exists to prevent: the need is universal — every consumer
     * selling through a native store has it — so the SDK answers it once rather than each host
     * answering it differently. [PlatformInfo] is the same signal that already decides key tier
     * and checkout path, so this cannot disagree with the SDK about what it is running on.
     *
     * @param email identifies the customer at a web provider. Optional: a store-billed subscriber
     *   is identified by their store account, not by anything PayCraft knows, so step 2 needs no
     *   email and a host that has none can still call this.
     */
    fun manageSubscription(email: String? = null) {
        val url = resolveManageUrl(email)
        PayCraftLogger.onManageSubscription(mode = "cloud", url = url)
        if (url != null) openUrlReporting(url)
    }

    /**
     * The destination [manageSubscription] would open, without opening it.
     *
     * Exposed so a host can decide whether to SHOW a "Manage subscription" affordance at all —
     * previously the only way to find out was to call it and watch nothing happen.
     */
    fun manageSubscriptionUrl(email: String? = null): String? = resolveManageUrl(email)

    private val _identityNotVerified = MutableStateFlow(false)

    /**
     * True after the server answered `identity_not_verified` to [cancelSubscription] / [changePlan] — this device is
     * not signed in as the subscriber while the app enforces identity. Cleared by a verified sign-in. The plan
     * section shows "Sign in to manage" while it is true.
     */
    val identityNotVerified: StateFlow<Boolean> = _identityNotVerified.asStateFlow()

    /** A verified sign-in (Google / Apple claim or the app's own session) proved this device's identity. */
    internal fun markIdentityVerified() {
        _identityNotVerified.value = false
    }

    /**
     * Cancels this device's Stripe / Razorpay subscription at period end through `subscription-cancel`. Never
     * throws. [SubscriptionActionResult.IdentityNotVerified] and [SubscriptionActionResult.ManageInStore] carry the
     * provider / store page ([manageSubscriptionUrl]) to fall back to; [email] names the customer at the provider.
     */
    suspend fun cancelSubscription(email: String? = null): SubscriptionActionResult =
        subscriptionAction(email) { service, token -> service.cancelSubscription(token) }

    /** Moves this device's subscription to [sku] through `subscription-change` (Stripe now, Razorpay at cycle end). */
    suspend fun changePlan(sku: String, email: String? = null): SubscriptionActionResult =
        subscriptionAction(email) { service, token -> service.changePlan(token, sku) }

    private suspend fun subscriptionAction(
        email: String?,
        call: suspend (PayCraftService, String) -> SubscriptionActionResult,
    ): SubscriptionActionResult {
        val service = KoinPlatform.getKoinOrNull()?.getOrNull<PayCraftService>()
        val token = DeviceTokenStore.getToken()
        val result = if (service == null || token == null) {
            SubscriptionActionResult.ManageInStore(null)
        } else {
            call(service, token)
        }
        _identityNotVerified.value = result is SubscriptionActionResult.IdentityNotVerified
        val manageEmail = email ?: runCatching { billingManager?.userEmail?.value }.getOrNull()
        return when (result) {
            is SubscriptionActionResult.IdentityNotVerified -> result.copy(
                manageUrl = manageSubscriptionUrl(manageEmail),
            )

            is SubscriptionActionResult.ManageInStore -> result.copy(manageUrl = manageSubscriptionUrl(manageEmail))

            is SubscriptionActionResult.Done -> result.also {
                // Same forced refresh the foreground hook runs, so the card shows "Ends …" / the new plan.
                runCatching { billingManager?.refreshStatus(force = true) }
            }

            is SubscriptionActionResult.Failed -> result
        }
    }

    private fun resolveManageUrl(email: String?): String? {
        val providerUrl = email?.let { runCatching { requireConfig().provider.getManageUrl(it) }.getOrNull() }
        if (providerUrl != null) return providerUrl
        return storeSubscriptionsUrl()
    }

    private fun storeSubscriptionsUrl(): String? {
        val provider = when (val state = runCatching { billingManager?.billingState?.value }.getOrNull()) {
            is BillingState.Premium -> state.status.provider
            is BillingState.BillingIssue -> state.provider
            else -> null
        }
        return storeSubscriptionsUrlFor(PlatformInfo.platform, provider)
    }

    // ─── Phase-4 paywall-presentation API (AC-10, AC-11, AC-12) ─────────────
    //
    // The two present APIs are ALWAYS public regardless of the resolved monetization
    // mode — per the union design in GOAL.md D3 the host may call either per-call
    // (a TrialManaged host can still trigger a contextual manual paywall; an
    // AdSupported host can still call presentPaywallIfNeeded to gate the paywall
    // on entitlement). Both dispatch through the same reactive [paywallPresentation]
    // StateFlow so a host's compose tree observing the flow will render the paywall
    // in a sheet identically for every trigger.

    /**
     * Present the paywall NOW — the manual/contextual entry point (AC-10). Always
     * public regardless of [monetizationMode]. Hosts call this from a "get premium"
     * button, a post-ad interstitial, a "download in HD" upsell, etc.
     *
     * Sets [paywallPresentation] to [PaywallPresentation.Shown] with the [Manual]
     * trigger — hosts observing the flow render [com.mobilebytelabs.paycraft.ui.PayCraftPaywallComposable]
     * in a modal sheet on state=Shown, dismiss the sheet + call [dismissPaywall] on
     * user close. Idempotent: calling twice while already Shown re-emits the same
     * state (harmless — StateFlow deduplicates identical values).
     */
    fun presentPaywall() {
        PayCraftLogger.onFlow("presentPaywall", "manual — mode=$resolvedMonetizationMode")
        _paywallPresentation.value = PaywallPresentation.Shown(
            trigger = PaywallPresentation.Shown.Trigger.Manual,
        )
    }

    /**
     * Present the paywall ONLY if the buyer does not already hold [entitlement]
     * (AC-10). Always public regardless of [monetizationMode]. A no-op when the
     * entitlement is active — mirroring RevenueCat's `presentPaywallIfNeeded`.
     *
     * Today PayCraft models a single "premium" entitlement (see
     * [com.mobilebytelabs.paycraft.core.EntitlementSnapshot]) — [isAdFree] is the
     * observable truth for that entitlement, so any [entitlement] name resolves
     * through the same flag until multi-entitlement support lands (out of scope
     * for Phase 4). Passing `null` uses the default "premium" name explicitly for
     * clarity in the [PaywallPresentation.Shown.entitlement] field.
     *
     * @param entitlement Optional entitlement to check; defaults to the SDK's
     *                    single "premium" entitlement. Recorded on the emitted
     *                    [PaywallPresentation.Shown.entitlement] for analytics.
     */
    fun presentPaywallIfNeeded(entitlement: String? = null) {
        // Entitlement-active no-op path — the AC-10 assertion. AdFreeEntitlement is the
        // single source of truth for "user is paying" (updated on every onAppOpen and
        // by hosts pushing subscription refreshes), so `isAdFree.value == true` is the
        // authoritative "premium is active" signal.
        if (AdFreeEntitlement.isAdFree.value) {
            PayCraftLogger.onFlow(
                "presentPaywallIfNeeded",
                "no-op — entitlement ${entitlement ?: DEFAULT_ENTITLEMENT} already active",
            )
            return
        }
        PayCraftLogger.onFlow(
            "presentPaywallIfNeeded",
            "showing — entitlement ${entitlement ?: DEFAULT_ENTITLEMENT} not active",
        )
        _paywallPresentation.value = PaywallPresentation.Shown(
            trigger = PaywallPresentation.Shown.Trigger.IfNeeded,
            entitlement = entitlement ?: DEFAULT_ENTITLEMENT,
        )
    }

    /**
     * App-open dispatch entry point (AC-11, AC-12). Hosts call this from their
     * app lifecycle onResume/onCreate hook (Android Activity, iOS SceneDelegate).
     * The dispatch is mode-driven:
     *
     * ─ [MonetizationMode.TrialManaged]: auto-presents the paywall ONCE per
     *   process when the buyer is NOT already premium AND has an active or
     *   just-ended trial (the convert-or-churn moment) AND
     *   [SessionDebounce.APP_OPEN_KEY] is not yet marked. Marks the debounce on
     *   present so a rapid app-open cycle does not re-present.
     *
     * ─ [MonetizationMode.AdSupported]: never auto-presents (the manual
     *   [presentPaywall] path is the only paywall trigger). Updates the
     *   [AdFreeEntitlement] flag from [entitlement.isPremium] so the host's ad
     *   gating stays in sync with the current subscription status.
     *
     * In both modes the [AdFreeEntitlement] flag is updated up-front so a single
     * onAppOpen call is the "resync entitlement + maybe present" combined signal
     * regardless of mode.
     *
     * @param entitlement Snapshot of the buyer's subscription state — hosts
     *                    derive from [com.mobilebytelabs.paycraft.core.BillingManager.isPremium].
     * @param trial       Snapshot of the buyer's trial state — hosts derive from
     *                    [com.mobilebytelabs.paycraft.core.BillingManager.isInTrial] +
     *                    [com.mobilebytelabs.paycraft.core.BillingManager.trialEndsAt].
     */
    fun onAppOpen(entitlement: EntitlementSnapshot, trial: TrialSnapshot) {
        // Update the ad-free flag from the snapshot up-front — the host observes
        // this in AdSupported mode to gate ads (AC-12), and in TrialManaged mode
        // the same signal represents "user is premium, don't nag with the paywall".
        AdFreeEntitlement.set(entitlement.isPremium)
        when (resolvedMonetizationMode) {
            MonetizationMode.TrialManaged -> {
                // Never nag a paying user — premium takes precedence over trial state
                // (a premium user WHO STARTED FROM TRIAL still has premium=true).
                if (entitlement.isPremium) {
                    PayCraftLogger.onFlow("onAppOpen", "trialManaged skip — buyer is premium")
                    return
                }
                // Never nag a buyer who never had a trial (isActive=false AND hasEnded=false).
                // isActiveOrNearExpiry captures the two auto-present classes: active trial
                // (mid-trial nudge) OR just-ended trial (convert-or-churn moment).
                if (!trial.isActiveOrNearExpiry) {
                    PayCraftLogger.onFlow("onAppOpen", "trialManaged skip — no active/ended trial")
                    return
                }
                // Once-per-session debounce (AC-11): if the paywall was already auto-presented
                // this process, do not present again on a subsequent onAppOpen — a rapid
                // background/foreground cycle would otherwise re-open the paywall.
                if (SessionDebounce.wasShown(SessionDebounce.APP_OPEN_KEY)) {
                    PayCraftLogger.onFlow("onAppOpen", "trialManaged skip — already shown this session")
                    return
                }
                SessionDebounce.mark(SessionDebounce.APP_OPEN_KEY)
                PayCraftLogger.onFlow(
                    "onAppOpen",
                    "trialManaged auto-present — trial.isActive=${trial.isActive} " +
                        "hasEnded=${trial.hasEnded} daysRemaining=${trial.daysRemaining}",
                )
                _paywallPresentation.value = PaywallPresentation.Shown(
                    trigger = PaywallPresentation.Shown.Trigger.TrialManagedAppOpen,
                )
            }

            MonetizationMode.AdSupported -> {
                // No auto-present in AdSupported mode (AC-12). The AdFreeEntitlement update
                // above already reflected the buyer's premium status; the host reads it to
                // gate ads and calls presentPaywall() itself when it wants to upsell.
                PayCraftLogger.onFlow(
                    "onAppOpen",
                    "adSupported — isAdFree=${entitlement.isPremium} (host owns paywall trigger)",
                )
            }
        }
    }

    /**
     * Reset the paywall presentation signal back to [PaywallPresentation.Hidden].
     * Hosts call this from the modal sheet's dismiss handler so the flow observer
     * closes the sheet. Idempotent: calling twice while already Hidden is a no-op.
     */
    fun dismissPaywall() {
        _paywallPresentation.value = PaywallPresentation.Hidden
    }

    /** Default entitlement name used when [presentPaywallIfNeeded] is called without one. */
    private const val DEFAULT_ENTITLEMENT = "premium"

    /** Settings key: the last `/config` `nudge` block, as served. */
    private const val KEY_NUDGE_CONFIG = "paycraft.nudge.config"

    /** Keeps the tenant's `nudge` block (only that block) for reminders scheduled before the next fetch. */
    private fun rememberNudgeConfig(raw: String) {
        runCatching {
            val nudge = (Json.parseToJsonElement(raw) as? JsonObject)?.get("nudge") as? JsonObject
            // No block = a server without the reminder settings: the defaults apply, not a stale earlier copy.
            if (nudge == null) {
                platformSettings().remove(KEY_NUDGE_CONFIG)
            } else {
                platformSettings().putString(KEY_NUDGE_CONFIG, JsonObject(mapOf("nudge" to nudge)).toString())
            }
        }.onFailure { PayCraftLogger.onError("loadConfig", "nudge config not kept: ${it.message}") }
    }
}

data class InitOptions(
    val localeOverride: String? = null, // ISO 3166-1 alpha-2; null = system locale
    val skipCache: Boolean = false,
    val debug: Boolean = false,
    /**
     * Force test or live, overriding the build-type default ([PayCraft.mode]).
     *
     * OPTIONAL and null by default — the whole point of the build-type rule is that a correctly
     * built app needs nothing here. Set it for the cases the rule cannot see:
     *   • exercising the LIVE checkout from a debug build before a release
     *   • JVM / JS / WasmJs, where no runtime signal distinguishes a development build
     *   • an automated test that must pin a mode regardless of how it was compiled
     *
     * Deliberately NOT named `testMode: Boolean`: a boolean has no "unset" state, so every caller
     * would have to decide a value and the build-type default could never apply.
     */
    val modeOverride: PayCraft.Mode? = null,
)

data class PayCraftConfig(
    val supabaseUrl: String,
    val supabaseAnonKey: String,
    val provider: PaymentProvider,
    val plans: List<BillingPlan>,
    val benefits: List<BillingBenefit>,
    val supportEmail: String,
    val apiKey: String? = null,
    val source: ConfigSource = ConfigSource.Cloud,
)

enum class ConfigSource { Cloud, SelfHosted, Mock }

/**
 * The tenant's PRIMARY provider for the active platform. The `/config` server orders
 * [SuiteConfig.providers] by the tenant's per-platform routing preference (migration 075), so the
 * SDK trusts that server order and takes the head rather than making its own arbitrary pick — a
 * "desktop → Stripe" tenant gets Stripe first on desktop, an "android → Razorpay" tenant gets
 * Razorpay first on Android. Returns null only when the tenant has zero enabled providers.
 */
internal fun SuiteConfig.primaryProvider(): ProviderDto? = providers.firstOrNull()

/**
 * Map a cloud-fetched [SuiteConfig] into the existing [PayCraftConfig] shape.
 * The primary provider is the server-ordered head ([primaryProvider]) — the tenant's per-platform
 * preference — not an arbitrary DB pick. Multi-provider apps consume `SuiteConfig.providers`
 * directly (in the same server order) via the bottom-sheet picker.
 */
internal fun SuiteConfig.toPayCraftConfig(
    backend: PayCraftBackend,
    apiKey: String?,
    nativePricesBySku: Map<String, NativeDisplayPrice> = emptyMap(),
): PayCraftConfig {
    val firstProvider = primaryProvider()
    val provider: PaymentProvider = if (firstProvider != null) {
        SuiteProviderAdapter(firstProvider)
    } else {
        SuiteProviderAdapter.empty()
    }
    return PayCraftConfig(
        supabaseUrl = backend.supabaseUrl,
        supabaseAnonKey = backend.supabaseAnonKey,
        provider = provider,
        plans = products.toBillingPlans(paywall.popularPlanSku, nativePricesBySku),
        benefits = emptyList(), // benefits surface on PaywallDto.themeJsonb in cloud mode
        supportEmail = paywall.supportEmail ?: "support@paycraft.mobilebytesensei.com",
        apiKey = apiKey,
        source = when (backend) {
            is PayCraftBackend.Cloud -> ConfigSource.Cloud
            is PayCraftBackend.SelfHosted -> ConfigSource.SelfHosted
            is PayCraftBackend.Mock -> ConfigSource.Mock
        },
    )
}

private fun List<ProductDto>.toBillingPlans(
    popularSku: String?,
    nativePricesBySku: Map<String, NativeDisplayPrice> = emptyMap(),
): List<BillingPlan> {
    // EVERY sellable type, and a DENYLIST rather than an allowlist — deliberately.
    //
    // This was `filter { type == "subscription" || type == "lifetime" }`, which dropped
    // `consumable` and `one_time` BEFORE the map below ever ran. The cost was not a missing row
    // in one list: it made `isConsumable = dto.type == "consumable"` (further down) UNREACHABLE,
    // so the flag was permanently false for every product in the app, and three unrelated things
    // broke in ways that each looked like their own bug —
    //
    //   * PayCraftStoreSection rendered "No products available" against a tenant that had packs;
    //   * ConsumableDrainer's `plans.filter { it.isConsumable }` matched nothing, so purchased
    //     units were never drained into the host (the balance just sat on the server);
    //   * PayCraftBillingManager.isConsumableStoreProduct returned false, so a pack purchase was
    //     ACKNOWLEDGED instead of CONSUMED — Play then refuses to sell it again, permanently.
    //
    // An allowlist is what let that happen: a type the server learned and this list did not
    // silently vanishes, and the symptom appears far from the cause. A denylist fails the other
    // way — a new type SHOWS UP, where it is noticed. `trial` is the one genuine exclusion,
    // because a trial is not independently sellable: it attaches to a parent product and is
    // folded into it as `trialDays` below.
    val sellable = filter { it.type != "trial" }
        .sortedBy { it.displayOrder }
    val trials = filter { it.type == "trial" }
    return sellable.mapIndexed { idx, dto ->
        // Prefer the NATIVE store price (Play/StoreKit) when one was resolved for this sku — it is
        // the store truth (already reflects the store storefront, e.g. ₹799 from the IN storefront)
        // and its own formatted string is authoritative, overriding the cloud /config price+currency.
        val nativePrice = nativePricesBySku[dto.sku]

        val attachedTrial = trials.firstOrNull { it.attachesToProductId == dto.id }
        val catalogTrialDays = when {
            attachedTrial != null -> attachedTrial.trialDurationDays
            dto.trialEnabled -> dto.trialDurationDays
            else -> null
        }
        // The store's per-shopper trial outranks the catalogue's, exactly like the price above.
        val trialDays = resolveAdvertisedTrialDays(catalogTrialDays, nativePrice)

        // Resolve the display amounts. resolvedPrice wins (per-locale); fall back to
        // baseCurrency for tenants without a tenant_pricing row.
        val originalCents = dto.resolvedPrice?.amountCents ?: dto.basePriceCents
        val originalCurrency = nativePrice?.currencyCode ?: dto.resolvedPrice?.currency ?: dto.baseCurrency

        // Apply the auto-discount when discount_percent is set AND not expired.
        // Server-side /config already strips expired discounts (see edge function),
        // so by the time we land here a non-null discountPercent means it's active.
        // Discounts apply to the cloud amount only; a native store price is the store's own final
        // charge, so it is shown as-is (the store applies its own promotions).
        val discountPercent = dto.discountPercent?.takeIf { it in 1..99 }
        val effectiveCents = if (discountPercent != null) {
            (originalCents.toLong() * (100 - discountPercent) / 100).toInt()
        } else {
            originalCents
        }

        BillingPlan(
            id = dto.sku,
            sku = dto.sku,
            name = dto.displayName,
            price = nativePrice?.formatted ?: formatMoney(effectiveCents, originalCurrency),
            originalPrice = if (discountPercent != null && nativePrice == null) {
                formatMoney(originalCents, originalCurrency)
            } else {
                null
            },
            discountPercent = if (nativePrice == null) discountPercent else null,
            discountEndsAt = if (discountPercent != null && nativePrice == null) dto.discountEndsAt else null,
            interval = dto.interval ?: "lifetime",
            rank = idx,
            isPopular = popularSku != null && dto.sku == popularSku,
            trialDays = trialDays,
            currency = originalCurrency.uppercase(),
            // Carry the native store product ids so the Android/iOS billing lanes can transact
            // against them (Google Play Billing / StoreKit2). All current PayCraft products are
            // digital subscriptions/lifetime unlocks → isDigital stays true (default).
            // Server-resolved: which provider this platform transacts with, and the id to use.
            storeBinding = dto.storeBinding,
            // Carried EXPLICITLY, not derived: `interval` above collapses a null interval to
            // "lifetime", which makes a consumable indistinguishable from a one-time unlock —
            // and Play finishes those two with different calls.
            isConsumable = dto.type == "consumable",
            grantQuantity = dto.grantQuantity,
            accessDurationHours = dto.accessDurationHours?.takeIf { it > 0 },
        )
    }
}

private fun formatMoney(amountCents: Int, currency: String): String = when (currency.uppercase()) {
    "INR" -> "₹${amountCents / 100}"
    "USD" -> "$${amountCents / 100.0}"
    "EUR" -> "€${amountCents / 100.0}"
    "GBP" -> "£${amountCents / 100.0}"
    else -> "$currency ${amountCents / 100.0}"
}

/**
 * Adapter that turns a cloud-fetched [com.mobilebytelabs.paycraft.config.ProviderDto] into the
 * existing PaymentProvider interface. The payment-link map is picked strictly by
 * [PayCraft.mode] — a Test-mode build reads `testPaymentLinksBySku`, a Live one reads
 * `livePaymentLinksBySku`. No cross-mode fallback: using a test key with no test link
 * should fail loudly, not silently route through live.
 *
 * The lookup walks `bySku[plan.sku]?[plan.currency]` first, then falls back to USD
 * within the same plan so locales without a dedicated link still route somewhere
 * Stripe can render. A missing plan entry throws with a clear remediation hint.
 */
private class SuiteProviderAdapter(private val dto: ProviderDto?) : PaymentProvider {
    override val name: String = dto?.provider ?: "cloud"

    override fun getCheckoutUrl(plan: BillingPlan, email: String?): String {
        val bySku = when (PayCraft.mode) {
            PayCraft.Mode.Test -> dto?.testPaymentLinksBySku ?: emptyMap()

            // Default to live for both Live and Unknown — Unknown can only happen
            // with a Mock backend that has no apiKey, in which case checkout is
            // never reached through the live flow.
            PayCraft.Mode.Live, PayCraft.Mode.Unknown -> dto?.livePaymentLinksBySku ?: emptyMap()
        }
        val perCurrency = bySku[plan.sku] ?: error(noLinkMessage(plan, PayCraft.activeCurrency))
        // Single deciding point: EVERY provider keys off PayCraft.activeCurrency (the one
        // currency the displayed price uses) with the SAME shared fallback resolved in
        // CurrencyResolver — so two providers can never route different currencies, and the
        // checkout currency can't silently diverge from the price shown on the paywall.
        val currency = CurrencyResolver.checkoutCurrency(PayCraft.activeCurrency, perCurrency.keys)
        val url = perCurrency[currency] ?: error(noLinkMessage(plan, currency))
        return withEmailParam(url, "prefilled_email", email)
    }

    override fun getManageUrl(email: String): String? = null

    override val webhookFunctionName: String = "${dto?.provider}-webhook"

    /**
     * Say what is actually wrong, and name a remedy that can actually work.
     *
     * "Add a payment link for this product" is sound advice for a one-time product and DEAD WRONG
     * for a subscription: Razorpay does not issue a reusable link for a Plan. A subscription is
     * bound to one customer's mandate, so its checkout URL can only be minted per customer, server
     * side (dashboard/lib/razorpay-subscription-initiator.ts does exactly this and returns a
     * short_url). Sending an operator to the dashboard to create a link that cannot exist is worse
     * than saying nothing — they will look, find no such control, and conclude the SDK is broken.
     *
     * Observed on device 2026-09-18: a plan carrying
     * `storeBinding(provider=razorpay, productId=plan_TdDLIDmBCIuVOg)` failed with the old message
     * while the binding named the very plan a subscription could have been created from.
     */
    private fun noLinkMessage(plan: BillingPlan, currency: String): String {
        val binding = plan.storeBinding
        val mode = PayCraft.mode.name.lowercase()
        val isPlanBinding = binding != null &&
            binding.provider !in setOf("google_play", "app_store") &&
            binding.productId.startsWith("plan_")
        return if (isPlanBinding) {
            // Written when no api-key-authenticated checkout endpoint existed; one does now
            // (functions/v1/checkout-initiate), and `requiresServerCheckout` routes this case there
            // before checkout ever reaches this adapter. Reaching this message therefore means the
            // server lane was NOT taken when it should have been — so it says that, rather than the
            // old "this cannot work today", which would send an operator chasing a solved problem.
            "Plan ${plan.sku} is bound to ${binding.provider} plan ${binding.productId}, which has " +
                "no reusable checkout link by design — a ${binding.provider} subscription is created " +
                "per customer at functions/v1/checkout-initiate. Reaching this path means the server " +
                "checkout lane was skipped; check that the SDK is initialized with an API key and " +
                "that /config reports this provider."
        } else {
            "Plan ${plan.sku} has no $mode-mode checkout URL for currency $currency " +
                "(active=${PayCraft.activeCurrency}) — add a $mode-mode payment link for this " +
                "product in the PayCraft dashboard, in that currency."
        }
    }

    companion object {
        fun empty(): SuiteProviderAdapter = SuiteProviderAdapter(null)
    }
}

expect object PayCraftPlatform {
    /**
     * Open [url] in the system browser. [onResult] says whether the OS ACCEPTED the request — `false` is a
     * refusal (iOS declining a deprecated call, no handler for the scheme, a blocked popup), and it is a
     * failure the caller must surface: a buyer who tapped Continue and saw nothing has no other signal.
     * A platform that cannot know (Android fires an Intent) reports `true` once the Intent was accepted.
     */
    fun openUrl(url: String, onResult: (Boolean) -> Unit = {})
}
