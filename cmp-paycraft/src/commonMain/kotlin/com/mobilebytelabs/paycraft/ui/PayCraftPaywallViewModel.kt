package com.mobilebytelabs.paycraft.ui

import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import com.mobilebytelabs.paycraft.PayCraft
import com.mobilebytelabs.paycraft.analytics.PayCraftFailure
import com.mobilebytelabs.paycraft.analytics.PayCraftFailureStage
import com.mobilebytelabs.paycraft.billing.CheckoutLane
import com.mobilebytelabs.paycraft.billing.resolveCheckoutLane
import com.mobilebytelabs.paycraft.config.ProviderDto
import com.mobilebytelabs.paycraft.core.BillingManager
import com.mobilebytelabs.paycraft.debug.PayCraftLogLevel
import com.mobilebytelabs.paycraft.debug.platformLog
import com.mobilebytelabs.paycraft.model.BillingPlan
import com.mobilebytelabs.paycraft.model.BillingState
import com.mobilebytelabs.paycraft.network.CheckoutInitiateClient
import com.mobilebytelabs.paycraft.platform.PlatformInfo
import com.mobilebytelabs.paycraft.winback.ExitSurveyConfig
import com.mobilebytelabs.paycraft.winback.ExitSurveyGate
import com.mobilebytelabs.paycraft.winback.WinbackOffer
import com.mobilebytelabs.paycraft.winback.WinbackResult
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.receiveAsFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch

private const val TAG = "PayCraftPaywallViewModel"

/** Error class of a checkout the OS would not open a page for — distinct from a provider or server refusal. */
internal const val URL_OPEN_ERROR_CLASS = "url_open"

internal class PayCraftPaywallViewModel(private val billingManager: BillingManager) : ViewModel() {

    private val _state = MutableStateFlow(PayCraftPaywallState())
    val state: StateFlow<PayCraftPaywallState> = _state.asStateFlow()

    private val _events = Channel<PayCraftPaywallEvent>(Channel.BUFFERED)
    val events = _events.receiveAsFlow()

    /** Paywall analytics: where the buyer is and where they leave (GOAL AC-2). Replaced in tests. */
    internal var funnel = PaywallFunnelTracker()

    /** The paywall became visible. Called by the composable each time it shows — the ViewModel outlives it. */
    fun onShown() = funnel.shown()

    // ── Exit survey + win-back offer (paycraft-paywall-analytics, GOAL D6/D7) ────────────────────
    // Seams: replaced in tests; production reads the live config, the device-persisted cap and the network.
    internal var surveyConfig: () -> ExitSurveyConfig? = { PayCraft.exitSurvey.value }
    internal var surveyGate: ExitSurveyGate? = null
    internal var winback: suspend (code: String, step: String, sku: String?, freeText: String?) -> WinbackResult =
        { code, step, sku, text -> PayCraft.answerExitSurvey(code, step, sku, text) }

    private val surveyState = MutableStateFlow<ExitSurveyUi?>(null)

    /** What the survey surface shows instead of the paywall body; null = the paywall. */
    internal val survey: StateFlow<ExitSurveyUi?> = surveyState.asStateFlow()

    /**
     * Closing: once per cap (not premium, enabled) offer the exit discount first, then the survey if it's declined
     * or there is none; otherwise tell the host to close.
     */
    private fun closeOrAsk() {
        val abandonedAt = funnel.abandoned()
        val cfg = surveyConfig()
        val gate = surveyGate ?: PayCraft.exitSurveyGate.also { surveyGate = it }
        if (abandonedAt != null && surveyState.value == null && gate.shouldShow(cfg, _state.value.isPremium)) {
            gate.markShown()
            // The SKU, not the plan id: winback looks the product up by sku (Reels Downloader answers carried
            // product ids, so the Play lane came back empty and an Android buyer could not get the offer).
            val asking = ExitSurveyUi.Asking(cfg!!, abandonedAt, _state.value.selectedPlan?.sku)
            if (cfg.exitOffer == null) {
                askOrClose(asking)
            } else {
                // The paywall stays up while the offer is fetched; a second close simply closes (the cap is spent).
                viewModelScope.launch {
                    when (val r = winback(EXIT_OFFER, asking.step.wire, asking.sku, null)) {
                        is WinbackResult.Offer -> showOffer(r.offer, asking.sku, then = asking)
                        else -> askOrClose(asking)
                    }
                }
            }
            return
        }
        dismiss()
    }

    private fun askOrClose(asking: ExitSurveyUi.Asking) {
        if (asking.cfg.reasons.isEmpty()) return dismiss()
        funnel.surveyShown(asking.step)
        surveyState.value = asking
    }

    private fun showOffer(offer: WinbackOffer, sku: String?, then: ExitSurveyUi.Asking? = null) {
        funnel.offerShown(offer.percentOff)
        val plan = planForOffer(_state.value.plans, offer.sku ?: sku) ?: _state.value.selectedPlan
        surveyState.value = ExitSurveyUi.OfferShown(offer, plan, then)
    }

    private fun dismiss() {
        surveyState.value = null
        viewModelScope.launch { _events.send(PayCraftPaywallEvent.Dismissed) }
    }

    fun onSurveyAnswer(code: String, freeText: String?) {
        val asking = surveyState.value as? ExitSurveyUi.Asking ?: return
        surveyState.value = asking.copy(sending = true)
        funnel.surveyAnswered(code)
        viewModelScope.launch {
            when (val r = winback(code, asking.step.wire, asking.sku, freeText)) {
                is WinbackResult.Offer -> showOffer(r.offer, asking.sku)
                is WinbackResult.Message -> surveyState.value = ExitSurveyUi.MessageShown(r.text)
                WinbackResult.None -> closeSurvey()
            }
        }
    }

    /** "Claim": the offer rides into checkout on every lane, and checkout starts for its plan. */
    fun onClaimOffer() {
        val shown = surveyState.value as? ExitSurveyUi.OfferShown ?: return
        PayCraft.activeWinbackOffer = shown.offer
        funnel.offerAccepted()
        surveyState.value = null
        shown.plan?.let { _state.update { s -> s.copy(selectedPlan = it) } }
        dispatch(PayCraftPaywallAction.Subscribe)
    }

    /** "Back to plans" from a message: the paywall again, as a fresh view. */
    fun onSurveyBack() {
        surveyState.value = null
        funnel.shown()
    }

    /** Skip / No thanks / close: the paywall closes — after an exit offer, the survey asks why first. */
    fun closeSurvey() {
        val shown = surveyState.value as? ExitSurveyUi.OfferShown
        if (shown != null) funnel.offerDeclined()
        shown?.then?.let { return askOrClose(it) }
        dismiss()
    }

    init {
        loadConfig()
        observeBillingState()
        fetchTrialEligibility()
        observeCheckoutReturns()
        observeUrlOpenRefusals()
    }

    /**
     * The buyer back from a hosted checkout page (the app returned to the foreground after one was opened):
     * `paycraft_checkout_return`, `success` when premium already arrived, else `unconfirmed`.
     */
    private fun observeCheckoutReturns() {
        viewModelScope.launch {
            PayCraft.appForegrounds.collect {
                if (funnel.awaitingCheckoutReturn) {
                    funnel.checkoutReturned(if (_state.value.isPremium) "success" else "unconfirmed")
                }
            }
        }
    }

    /** A checkout that never reached the provider, as the structured failure the attempt timeline groups. */
    private fun checkoutFailure(code: String, message: String?) = PayCraftFailure(
        PayCraftFailureStage.Sdk,
        errorClass = "paywall_vm",
        code = code,
        rawMessage = message.orEmpty(),
    )

    /**
     * The OS refused to open a page the SDK asked for. A checkout link (`sku` set) fails the attempt under its
     * own error class, so the dashboard can tell "the browser never opened" from a provider refusal; every
     * refusal becomes a visible error — the sheet closing on a silent no-op is exactly what hid the iOS defect.
     */
    private fun observeUrlOpenRefusals() {
        viewModelScope.launch {
            PayCraft.urlOpenRefusals.collect { refused ->
                logE(TAG) { "the OS refused to open a page (sku=${refused.sku})" }
                if (refused.sku != null) {
                    funnel.purchaseFailed(
                        PayCraftFailure(
                            PayCraftFailureStage.Sdk,
                            errorClass = URL_OPEN_ERROR_CLASS,
                            code = "os_refused",
                            rawMessage = "the OS refused to open the payment page",
                        ),
                    )
                }
                val what = if (refused.sku != null) "the payment page" else "that link"
                _state.update {
                    it.copy(
                        isSubmitting = false,
                        errorMessage = "Couldn't open $what. Check that a browser is available and try again.",
                    )
                }
            }
        }
    }

    /**
     * Server-derived trial eligibility (TR-006). Result flows into
     * [PayCraftPaywallState.isTrialEligible] which the paywall passes down to
     * [com.mobilebytelabs.paycraft.ui.components.PlanSelector]. Fetched once on
     * VM init — re-runs only when the user logs in (handled by observeBillingState
     * via billingState transitions, since login triggers a Premium/Free re-emit).
     */
    private fun fetchTrialEligibility() {
        viewModelScope.launch {
            val eligible = billingManager.checkTrialEligibility()
            _state.update { current -> current.copy(isTrialEligible = eligible) }
        }
    }

    /**
     * Set once the user taps a plan card — prevents a reactive config refresh from
     * clobbering their explicit pick back to the default "popular" plan.
     */
    private var userPickedPlan = false

    private fun loadConfig() {
        // Seed from whatever config is already present (cache/synchronous), then keep
        // plans + the default selection in sync with cloud refreshes. The previous
        // one-shot read left `selectedPlan` stuck on the first-paint snapshot: when the
        // cached config lacked popular_plan_sku the selection ring landed on the first
        // plan (Pro Monthly) while a later cloud refresh moved the MOST POPULAR badge to
        // the popular plan (Pro Quarterly) — so badge and selection diverged. Collecting
        // the suite flow re-resolves both against the freshest config on every emission.
        applyConfig()
        viewModelScope.launch {
            PayCraft.suiteConfigFlow.collect { applyConfig() }
        }
    }

    private fun applyConfig() {
        val config = PayCraft.config ?: return
        val providers = PayCraft.suiteConfig?.providers ?: emptyList()
        _state.update { current ->
            // The paywall sells PLANS. config.plans is the whole catalogue now that consumables
            // reach it, so a coin pack would appear in the plan grid beside the subscriptions —
            // which is exactly what PayCraftStoreSection exists to keep separate.
            val plans = config.plans.filterNot { it.isConsumable }
            val selection = if (userPickedPlan) {
                // Preserve the user's pick (re-fetched from the refreshed list so the
                // BillingPlan instance stays current); fall back if it vanished.
                plans.firstOrNull { it.id == current.selectedPlan?.id }
                    ?: initialSelectedPlan(plans, current.currentPlanRank, experimentDefaultSku())
            } else {
                initialSelectedPlan(plans, current.currentPlanRank, experimentDefaultSku())
            }
            current.copy(
                plans = plans,
                benefits = config.benefits,
                supportEmail = config.supportEmail,
                selectedPlan = selection,
                suiteProviders = providers,
            )
        }
    }

    private fun experimentDefaultSku(): String? = runCatching { PayCraft.activeExperiment?.defaultSku }.getOrNull()

    private fun observeBillingState() {
        viewModelScope.launch {
            var previous: BillingState? = null
            billingManager.billingState.collect { billingState ->
                if (billingState is BillingState.DeviceConflict &&
                    previous !is BillingState.DeviceConflict
                ) {
                    funnel.deviceLimitShown()
                }
                if (billingState is BillingState.Premium) {
                    funnel.purchaseSucceeded(billingState.status.plan)
                    PayCraft.activeWinbackOffer = null // used (or no longer needed)
                }
                previous = billingState
                val currentPlanRank = when (billingState) {
                    is BillingState.Premium -> {
                        val planId = billingState.status.plan
                        _state.value.plans.firstOrNull { it.id == planId }?.rank ?: 0
                    }

                    else -> 0
                }
                _state.update { current ->
                    val updatedState = current.copy(
                        billingState = billingState,
                        isSubmitting = false,
                        currentPlanRank = currentPlanRank,
                        errorMessage = when (billingState) {
                            is BillingState.Error -> billingState.message
                            else -> null
                        },
                    )
                    // Re-resolve selected plan when billing state changes
                    updatedState.copy(
                        selectedPlan = initialSelectedPlan(updatedState.plans, currentPlanRank, experimentDefaultSku()),
                    )
                }
            }
        }

        viewModelScope.launch {
            billingManager.userEmail.collect { email ->
                if (email != null && _state.value.userEmail == null) funnel.signInCompleted()
                _state.update { current -> current.copy(userEmail = email) }
            }
        }
    }

    fun dispatch(action: PayCraftPaywallAction) {
        logD(TAG) { "Action dispatched: $action" }
        when (action) {
            is PayCraftPaywallAction.SelectPlan -> onSelectPlan(action)

            is PayCraftPaywallAction.UpdateEmail -> onUpdateEmail(action)

            is PayCraftPaywallAction.Subscribe -> onSubscribe()

            is PayCraftPaywallAction.ShowProviderSheet -> onShowProviderSheet(action)

            is PayCraftPaywallAction.DismissProviderSheet -> onDismissProviderSheet()

            is PayCraftPaywallAction.SubmitCheckoutEmail -> onSubmitCheckoutEmail(action.email)

            is PayCraftPaywallAction.DismissCheckoutEmailPrompt ->
                _state.update { it.copy(checkoutEmailPrompt = null, emailError = null, isSubmitting = false) }

            is PayCraftPaywallAction.CheckoutWithProvider -> onCheckoutWithProvider(action)

            is PayCraftPaywallAction.ManageSubscription -> onManageSubscription()

            is PayCraftPaywallAction.LogIn -> onLogIn()

            is PayCraftPaywallAction.LogOut -> onLogOut()

            is PayCraftPaywallAction.Dismiss -> onDismiss()

            is PayCraftPaywallAction.RefreshStatus -> onRefreshStatus()

            is PayCraftPaywallAction.ContactSupport -> onContactSupport()

            is PayCraftPaywallAction.ClearError -> onClearError()

            is PayCraftPaywallAction.RestoreSubscription -> onRestoreSubscription(action)

            is PayCraftPaywallAction.ClearRestoreResult -> onClearRestoreResult()

            is PayCraftPaywallAction.OpenRestoreSheet -> _state.update { it.copy(isRestoreSheetVisible = true) }

            is PayCraftPaywallAction.CloseRestoreSheet -> _state.update {
                it.copy(isRestoreSheetVisible = false, alreadySubscribedEmail = null)
            }

            is PayCraftPaywallAction.SurfaceClosed -> {
                funnel.abandoned() // a swipe / back press closes the surface without a Dismiss action
                _state.update {
                    it.copy(isRestoreSheetVisible = false, providerSheetTarget = null, isSubmitting = false)
                }
            }

            is PayCraftPaywallAction.LoginWithOAuth -> onLoginWithOAuth(action)

            is PayCraftPaywallAction.ConfirmDeviceTransfer -> onConfirmDeviceTransfer()

            is PayCraftPaywallAction.RemoveDeviceAndTransfer -> onConfirmDeviceTransfer(action.deviceRef)

            is PayCraftPaywallAction.CancelDeviceTransfer -> onCancelDeviceTransfer()

            is PayCraftPaywallAction.ContactSupportManualTransfer -> onContactSupportManualTransfer()
        }
    }

    /**
     * The paywall design's pre-selected plan, applied when it opens. It selects the plan like a tap but is NOT the
     * buyer's choice, so it emits no `paycraft_plan_select` — otherwise every paywall view would count as a plan pick.
     */
    internal fun applyDefaultPlan(plan: BillingPlan) {
        // Held like a pick so a config refresh does not swap it for the "popular" plan (the ring and the charge
        // must agree) — only the analytics differ from onSelectPlan.
        userPickedPlan = true
        // The A/B variant's pre-selected plan outranks the design's: it is what the experiment is testing.
        val chosen = experimentDefaultPlan(_state.value.plans, experimentDefaultSku()) ?: plan
        _state.update { it.copy(selectedPlan = chosen) }
    }

    private fun onSelectPlan(action: PayCraftPaywallAction.SelectPlan) {
        userPickedPlan = true
        _state.update { it.copy(selectedPlan = action.plan) }
        funnel.planSelected(action.plan)
    }

    private fun onUpdateEmail(action: PayCraftPaywallAction.UpdateEmail) {
        _state.update {
            it.copy(
                email = action.email,
                emailError = null,
            )
        }
    }

    private fun onSubscribe() {
        val currentState = _state.value
        val plan = currentState.selectedPlan ?: run {
            _state.update { it.copy(errorMessage = "Please select a plan") }
            return
        }

        val email = currentState.email.trim()
        if (email.isNotBlank() && !currentState.isEmailValid) {
            _state.update { it.copy(emailError = "Please enter a valid email address") }
            return
        }

        // ALREADY SUBSCRIBED → restore, never a second charge. A web checkout cannot refuse a buyer who
        // already pays (a payment link takes anyone's card), so ask first. The Play lane is skipped:
        // the store itself refuses a second purchase of the same subscription.
        val knownEmail = email.ifBlank { currentState.userEmail.orEmpty().trim() }
        val isPlayLane = PlatformInfo.platform.equals("android", ignoreCase = true) && plan.isDigital
        if (knownEmail.isBlank() || isPlayLane) {
            continueSubscribe(plan, email, currentState)
            return
        }
        _state.update { it.copy(isSubmitting = true, emailError = null) }
        viewModelScope.launch {
            if (billingManager.hasActiveSubscription(knownEmail)) {
                _state.update {
                    it.copy(isSubmitting = false, isRestoreSheetVisible = true, alreadySubscribedEmail = knownEmail)
                }
            } else {
                _state.update { it.copy(isSubmitting = false) }
                continueSubscribe(plan, email, _state.value)
            }
        }
    }

    private fun continueSubscribe(plan: BillingPlan, email: String, currentState: PayCraftPaywallState) {
        // AutoSkipWhenSingle: show the web-provider picker only when 2+ providers can take this purchase.
        // ANTI-STEERING (Payments policy): on Android for a digital product the pick is irrelevant —
        // checkout MUST go through Google Play Billing, never a web provider — so never surface the
        // web-provider sheet there. PayCraft.checkout() routes Android+digital to the Play lane. The same
        // holds for any native-store lane: the picker is a web-lane surface.
        //
        // CURRENCY GATE: a provider that cannot charge the currency the buyer sees is not offered —
        // PayCraft.providersForPlan keeps the ones with a link or a price/plan in it. Razorpay plans exist
        // in INR only, so a US buyer sees Stripe alone (and, being single, no sheet), an Indian buyer both.
        val isAndroidDigital = PlatformInfo.platform.equals("android", ignoreCase = true) && plan.isDigital
        val lane = resolveCheckoutLane(PlatformInfo.platform, plan)
        val eligible = if (isAndroidDigital ||
            lane !is CheckoutLane.Web
        ) {
            emptyList()
        } else {
            PayCraft.providersForPlan(plan)
        }
        if (eligible.size >= 2) {
            _state.update { it.copy(providerSheetProviders = eligible) }
            dispatch(PayCraftPaywallAction.ShowProviderSheet(plan))
            return
        }
        // Exactly one provider can take the buyer's currency: that is the pick, made for them — never the
        // primary binding, which may be the provider the gate just removed.
        if (eligible.size == 1 && currentState.suiteProviders.size >= 2) {
            dispatch(PayCraftPaywallAction.CheckoutWithProvider(plan, eligible.single()))
            return
        }
        val providers = currentState.suiteProviders

        _state.update { it.copy(isSubmitting = true, emailError = null) }
        if (email.isNotBlank()) billingManager.logIn(email)
        funnel.checkoutStarted(plan, checkoutProviderFor(lane, providers))

        // SERVER-MINTED CHECKOUT.
        //
        // Some plans have no static URL to open: a Razorpay subscription's auth link authorises one
        // customer's mandate, so it is created per buyer and cannot be a product-level link. Those
        // go through the checkout-initiate edge function, which holds the merchant secret the SDK
        // must never see and returns a short_url.
        //
        // Before this branch existed the static-link path was the only one, so every such plan hit
        // "no checkout URL for currency INR" and the buyer got nothing — while the plan id needed to
        // create the subscription sat in the very config the paywall had just rendered from.
        if (PayCraft.requiresServerCheckout(plan)) {
            startServerCheckout(plan, email, provider = null)
            return
        }
        // A missing/misconfigured checkout URL (no payment link for this plan+mode
        // in the dashboard) makes the provider adapter throw. Catch it here so a
        // config gap surfaces as an error state instead of crashing the host app.
        try {
            PayCraft.checkout(plan, email.ifBlank { null })
        } catch (t: Throwable) {
            logE(TAG) { "checkout failed for plan ${plan.id}: ${t.message}" }
            funnel.purchaseFailed(checkoutFailure("checkout_error", t.message))
            _state.update {
                it.copy(
                    isSubmitting = false,
                    errorMessage = "Couldn't start checkout. Please try again or contact support.",
                )
            }
            return
        }
        if (resolveCheckoutLane(PlatformInfo.platform, plan) is CheckoutLane.Web) funnel.hostedCheckoutLaunched()
        // Browser launches asynchronously — reset isSubmitting immediately so the
        // Continue button is interactive again when the user returns to the app.
        // (A refusal arrives later through PayCraft.urlOpenRefusals and sets the error then.)
        _state.update { it.copy(isSubmitting = false) }
        viewModelScope.launch {
            _events.send(PayCraftPaywallEvent.CheckoutLaunched(url = plan.id))
        }
    }

    /**
     * The one server-minted checkout, for the primary binding ([provider] null) and for a provider picked in
     * "Choose how to pay" alike — both resolve the email the same way and show the server's refusal as-is.
     */
    private fun startServerCheckout(plan: BillingPlan, typedEmail: String, provider: String?) {
        // `typedEmail` is the TEXT FIELD; `userEmail` is the address the SDK already knows for this
        // subscriber. A tenant-authored paywall need not contain an email input at all — cappy's
        // does not — so demanding the typed field asks for something the buyer has no way to
        // give, which is a dead button wearing a helpful message. Prefer what was typed (a buyer
        // correcting the address means it), fall back to who we know they are.
        val checkoutEmail = typedEmail.ifBlank { _state.value.userEmail.orEmpty().trim() }
        if (checkoutEmail.isBlank()) {
            // Razorpay needs a contact to bind the mandate to. ASK for it — a tree without an email field (Reels
            // Downloader's) left the old "Enter your email" message with nothing to type into — rather than
            // sending a request that can only fail at the PSP.
            _state.update {
                it.copy(
                    isSubmitting = false,
                    emailError = null,
                    checkoutEmailPrompt = CheckoutEmailPrompt(plan, provider),
                )
            }
            return
        }
        _state.update { it.copy(checkoutEmailPrompt = null) }
        viewModelScope.launch {
            when (val r = PayCraft.serverCheckoutUrl(plan, checkoutEmail, provider)) {
                is CheckoutInitiateClient.Result.Ok -> {
                    PayCraft.openUrlReporting(r.url, plan.sku)
                    funnel.hostedCheckoutLaunched()
                    _state.update { it.copy(isSubmitting = false) }
                    _events.send(PayCraftPaywallEvent.CheckoutLaunched(url = r.url))
                }

                // The server's refusal is written for a human ("no Razorpay plan for currency
                // USD — this product has plans for INR"), so it reaches the buyer as-is instead
                // of being flattened into "please try again".
                is CheckoutInitiateClient.Result.Rejected -> {
                    logE(TAG) { "checkout rejected for ${plan.sku}: ${r.message}" }
                    funnel.purchaseFailed(checkoutFailure("checkout_rejected", r.message))
                    _state.update { it.copy(isSubmitting = false, errorMessage = r.message) }
                }

                is CheckoutInitiateClient.Result.Error -> {
                    logE(TAG) { "checkout error for ${plan.sku}: ${r.message}" }
                    funnel.purchaseFailed(checkoutFailure("checkout_error", r.message))
                    _state.update {
                        it.copy(
                            isSubmitting = false,
                            errorMessage = "Couldn't start checkout. Please try again or contact support.",
                        )
                    }
                }
            }
        }
    }

    /** The email the prompt collected: validated, remembered as the typed address, and the checkout resumed. */
    private fun onSubmitCheckoutEmail(email: String) {
        val prompt = _state.value.checkoutEmailPrompt ?: return
        val typed = email.trim()
        _state.update { it.copy(email = typed) }
        if (!_state.value.isEmailValid) {
            _state.update { it.copy(emailError = "Please enter a valid email address") }
            return
        }
        billingManager.logIn(typed)
        _state.update { it.copy(isSubmitting = true, emailError = null) }
        startServerCheckout(prompt.plan, typed, prompt.provider)
    }

    private fun onShowProviderSheet(action: PayCraftPaywallAction.ShowProviderSheet) {
        _state.update { current ->
            // Dispatched directly (a host, a test) without the gate having run: offer every web provider.
            val sheet = current.providerSheetProviders.ifEmpty { current.suiteProviders }
            current.copy(providerSheetTarget = action.plan, providerSheetProviders = sheet)
        }
        funnel.providerSheetShown(action.plan)
    }

    private fun onDismissProviderSheet() {
        _state.update { it.copy(providerSheetTarget = null, isSubmitting = false) }
        funnel.providerSheetDismissed()
    }

    private fun onCheckoutWithProvider(action: PayCraftPaywallAction.CheckoutWithProvider) {
        _state.update { it.copy(providerSheetTarget = null, isSubmitting = true) }
        val email = _state.value.email.trim()
        if (email.isNotBlank()) billingManager.logIn(email)
        funnel.providerChosen(action.plan, action.provider.provider)
        funnel.checkoutStarted(action.plan, action.provider.provider)
        // The picked provider has no static link for this plan (a Razorpay subscription never does): the
        // server mints the page — the SAME path the primary binding takes, not a second one.
        if (PayCraft.requiresServerCheckout(action.plan, action.provider.provider)) {
            startServerCheckout(action.plan, email, action.provider.provider)
            return
        }
        try {
            PayCraft.checkoutWithProvider(action.plan, action.provider, email.ifBlank { null })
        } catch (t: Throwable) {
            logE(TAG) { "checkoutWithProvider failed for ${action.plan.id}: ${t.message}" }
            funnel.purchaseFailed(checkoutFailure("checkout_error", t.message))
            _state.update {
                it.copy(
                    isSubmitting = false,
                    errorMessage = "Couldn't start checkout with that provider. Try again or contact support.",
                )
            }
            return
        }
        if (resolveCheckoutLane(PlatformInfo.platform, action.plan) is CheckoutLane.Web) funnel.hostedCheckoutLaunched()
        // Reset isSubmitting after the browser intent fires — see [onSubscribe].
        _state.update { it.copy(isSubmitting = false) }
        viewModelScope.launch {
            _events.send(PayCraftPaywallEvent.CheckoutLaunched(url = action.plan.id))
        }
    }

    private fun onManageSubscription() {
        val email = _state.value.userEmail ?: return
        val supportEmail = _state.value.supportEmail
        PayCraft.manageSubscription(email)
        viewModelScope.launch {
            _events.send(PayCraftPaywallEvent.ManageLaunched(url = email))
        }
        logD(TAG) { "Managing subscription for $email, support: $supportEmail" }
    }

    private fun onLogIn() {
        val email = _state.value.email.trim()
        if (email.isBlank()) {
            _state.update { it.copy(emailError = "Please enter your email address") }
            return
        }
        if (!_state.value.isEmailValid) {
            _state.update { it.copy(emailError = "Please enter a valid email address") }
            return
        }
        _state.update { it.copy(isSubmitting = true, emailError = null) }
        billingManager.logIn(email)
    }

    private fun onLogOut() {
        billingManager.logOut()
        _state.update { it.copy(email = "") }
    }

    private fun onDismiss() {
        closeOrAsk()
    }

    private fun onRefreshStatus() {
        billingManager.refreshStatus()
    }

    private fun onContactSupport() {
        val supportEmail = _state.value.supportEmail
        if (supportEmail.isNotBlank()) {
            viewModelScope.launch {
                _events.send(PayCraftPaywallEvent.SupportEmailOpened(supportEmail))
            }
        }
    }

    private fun onClearError() {
        _state.update { it.copy(errorMessage = null) }
    }

    private fun onRestoreSubscription(action: PayCraftPaywallAction.RestoreSubscription) {
        val email = action.email.trim()
        if (email.isBlank()) return
        _state.update { it.copy(isRestoring = true, restoreResult = null) }
        // registerAndLogin() sets BillingState.Loading synchronously before returning,
        // so the collect below is guaranteed to see Loading first.
        billingManager.registerAndLogin(email)
        viewModelScope.launch {
            val finalState = billingManager.billingState.first { it !is BillingState.Loading }
            when (finalState) {
                is BillingState.Premium -> {
                    _state.update { it.copy(isRestoring = false, restoreResult = RestoreResult.Success) }
                    delay(1_500)
                    _state.update { it.copy(restoreResult = null) }
                    _events.send(PayCraftPaywallEvent.Dismissed)
                }

                is BillingState.DeviceConflict -> {
                    // Dismiss paywall — DeviceConflict is now the active billingState;
                    // the host screen's billingState observer will show the conflict UI.
                    _state.update { it.copy(isRestoring = false, restoreResult = null) }
                    _events.send(PayCraftPaywallEvent.Dismissed)
                }

                else -> {
                    _state.update { it.copy(isRestoring = false, restoreResult = RestoreResult.Failure) }
                }
            }
        }
    }

    private fun onLoginWithOAuth(action: PayCraftPaywallAction.LoginWithOAuth) {
        funnel.signInShown(action.provider.name.lowercase())
        _state.update { it.copy(isRestoring = true, restoreResult = null) }
        viewModelScope.launch {
            billingManager.loginWithOAuth(action.provider, action.idToken)
            val finalState = billingManager.billingState.first { it !is BillingState.Loading }
            when (finalState) {
                is BillingState.Premium -> {
                    _state.update { it.copy(isRestoring = false, restoreResult = RestoreResult.Success) }
                    delay(1_500)
                    _state.update { it.copy(restoreResult = null) }
                    _events.send(PayCraftPaywallEvent.Dismissed)
                }

                // OAuth verified ownership — OwnershipVerified state triggers confirmation dialog
                // billingState observer in observeBillingState() handles the UI update
                is BillingState.OwnershipVerified, is BillingState.DeviceConflict -> {
                    _state.update { it.copy(isRestoring = false) }
                }

                else -> {
                    _state.update { it.copy(isRestoring = false, restoreResult = RestoreResult.Failure) }
                }
            }
        }
    }

    /** User confirmed "Deactivate [device] and transfer here?" */
    private fun onConfirmDeviceTransfer(replaceDevice: String? = null) {
        _state.update { it.copy(isRestoring = true) }
        viewModelScope.launch {
            billingManager.confirmDeviceTransfer(replaceDevice)
            val finalState = billingManager.billingState.first { it !is BillingState.Loading }
            when (finalState) {
                is BillingState.Premium -> {
                    _state.update { it.copy(isRestoring = false, restoreResult = RestoreResult.Success) }
                    delay(1_500)
                    _state.update { it.copy(restoreResult = null) }
                    _events.send(PayCraftPaywallEvent.Dismissed)
                }

                else -> {
                    _state.update { it.copy(isRestoring = false) }
                }
            }
        }
    }

    /** User cancelled the transfer confirmation dialog → stay on DeviceConflict screen */
    private fun onCancelDeviceTransfer() {
        funnel.deviceLimitCancelled()
        // billingState is still OwnershipVerified — go back to last conflict
        // Re-trigger a fresh conflict state by re-registering (or just refresh)
        billingManager.refreshStatus()
    }

    /**
     * Gate 2: the manual route, for anyone OAuth cannot serve.
     * Opens a pre-filled mailto: with device + subscription info.
     */
    private fun onContactSupportManualTransfer() {
        val state = _state.value
        val billingState = state.billingState
        // `example.com` is RFC 2606 reserved — mail to it is guaranteed undeliverable. The blank
        // case is reachable exactly when the user is most stranded: on the built-in (layer 4)
        // surface no config has loaded, so state.supportEmail is still its empty default, and
        // "Contact support" would have opened a mailto to a black hole. The SDK's own address is
        // the same default PayCraft.kt already uses when a tenant supplies none.
        val supportEmail = state.supportEmail.ifBlank { "support@paycraft.mobilebytesensei.com" }

        val email = state.userEmail ?: ""
        val conflictDevice = when (billingState) {
            is BillingState.DeviceConflict -> billingState.conflictingDeviceName ?: "Unknown device"
            is BillingState.OwnershipVerified -> billingState.conflictingDeviceName ?: "Unknown device"
            else -> "Unknown device"
        }
        val thisDevice = PlatformInfo.deviceName

        val subject = "Manual subscription transfer request"
        val body = """
            Hello,

            I need help transferring my subscription to a new device.

            Account email: $email
            Current device (active): $conflictDevice
            New device (this device): $thisDevice

            Please transfer the subscription to my new device.

            Thank you
        """.trimIndent()

        val mailto = "mailto:$supportEmail?subject=${subject.encodeForMailto()}&body=${body.encodeForMailto()}"

        viewModelScope.launch {
            _events.send(PayCraftPaywallEvent.ManualTransferEmailOpened(mailto))
        }
    }

    private fun onClearRestoreResult() {
        _state.update { it.copy(restoreResult = null) }
    }
}

private fun String.encodeForMailto(): String = this.replace(" ", "%20")
    .replace("\n", "%0A")
    .replace(":", "%3A")
    .replace("@", "%40")

// ── Logging shim ─────────────────────────────────────────────────────────────
// Kermit was removed from PayCraft: it was a published transitive dependency doing nothing this
// SDK does not already do itself, and its version skewed against consumers (PayCraft 2.1.0 vs
// reels-downloader 2.0.8 crashed at launch on Logger$Companion.d$default; holding at the
// consumer's 2.0.5 broke this file with overload ambiguity). A dependency the SDK does not need
// cannot skew, so it is gone rather than pinned.
//
// These keep Kermit's exact call SHAPE — `logD(TAG) { "..." }` — so every existing trailing lambda
// is untouched and the message is still built lazily, only when logging is on.
private inline fun logD(tag: String, message: () -> String) = platformLog(PayCraftLogLevel.DEBUG, tag, message())

private inline fun logW(tag: String, message: () -> String) = platformLog(PayCraftLogLevel.WARN, tag, message())

private inline fun logE(tag: String, message: () -> String) = platformLog(PayCraftLogLevel.ERROR, tag, message())

/** The `winback` reason code of the exit offer (migration 226) — not a survey answer. */
internal const val EXIT_OFFER = "exit_offer"

/** The exit-survey surface's state. */
internal sealed interface ExitSurveyUi {
    data class Asking(
        val cfg: ExitSurveyConfig,
        val step: com.mobilebytelabs.paycraft.analytics.PayCraftStep,
        val sku: String?,
        val sending: Boolean = false,
    ) : ExitSurveyUi

    /** [then]: the survey to ask if this offer (the exit offer) is declined; null closes the paywall. */
    data class OfferShown(val offer: WinbackOffer, val plan: BillingPlan?, val then: Asking? = null) : ExitSurveyUi

    data class MessageShown(val text: String) : ExitSurveyUi
}

/**
 * The provider a checkout goes through, as far as the paywall knows it when checkout starts: the store for a native
 * lane, else the only configured provider. Null when the buyer still has a choice to make (several web providers).
 */
internal fun checkoutProviderFor(lane: CheckoutLane, providers: List<ProviderDto>): String? = when (lane) {
    is CheckoutLane.NativePlay -> "google_play"
    is CheckoutLane.NativeStoreKit -> "app_store"
    else -> providers.singleOrNull()?.provider
}

/** The plan a win-back offer is for: matched by SKU (what the server speaks); a legacy plan-id value still matches. */
internal fun planForOffer(plans: List<BillingPlan>, sku: String?): BillingPlan? =
    sku?.let { s -> plans.firstOrNull { it.sku == s } ?: plans.firstOrNull { it.id == s } }

/** The plan of [sku] (the device's A/B variant `default_sku`), or null when there is none or no plan has it. */
internal fun experimentDefaultPlan(plans: List<BillingPlan>, sku: String?): BillingPlan? =
    sku?.let { s -> plans.firstOrNull { it.sku == s } }

/**
 * The plan the paywall opens on. Premium: the next rank up (else the current plan). Otherwise the A/B variant's
 * [experimentSku] when it names a plan, else the popular plan, else the first.
 */
internal fun initialSelectedPlan(plans: List<BillingPlan>, currentPlanRank: Int, experimentSku: String?): BillingPlan? {
    if (currentPlanRank > 0) {
        val nextUp = plans.filter { it.rank > currentPlanRank }.minByOrNull { it.rank }
        if (nextUp != null) return nextUp
        // Already on highest — keep current plan selected
        return plans.firstOrNull { it.rank == currentPlanRank }
    }
    return experimentDefaultPlan(plans, experimentSku) ?: plans.firstOrNull { it.isPopular } ?: plans.firstOrNull()
}
