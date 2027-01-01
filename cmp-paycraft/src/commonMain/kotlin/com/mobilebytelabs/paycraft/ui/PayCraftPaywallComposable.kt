package com.mobilebytelabs.paycraft.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawing
import androidx.compose.foundation.layout.wrapContentHeight
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Scaffold
import androidx.compose.material3.SnackbarHost
import androidx.compose.material3.SnackbarHostState
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalUriHandler
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.mobilebytelabs.paycraft.LocalPayCraftConfig
import com.mobilebytelabs.paycraft.PayCraft
import com.mobilebytelabs.paycraft.config.ConfigResult
import com.mobilebytelabs.paycraft.config.SuiteConfig
import com.mobilebytelabs.paycraft.config.productForRole
import com.mobilebytelabs.paycraft.config.roleForSku
import com.mobilebytelabs.paycraft.di.rememberPayCraftUiModule
import com.mobilebytelabs.paycraft.generated.resources.Res
import com.mobilebytelabs.paycraft.generated.resources.paycraft_paywall_test_mode
import com.mobilebytelabs.paycraft.generated.resources.paycraft_period_lifetime
import com.mobilebytelabs.paycraft.generated.resources.paycraft_period_month
import com.mobilebytelabs.paycraft.generated.resources.paycraft_period_month_short
import com.mobilebytelabs.paycraft.generated.resources.paycraft_period_quarter
import com.mobilebytelabs.paycraft.generated.resources.paycraft_period_semiannual
import com.mobilebytelabs.paycraft.generated.resources.paycraft_period_week
import com.mobilebytelabs.paycraft.generated.resources.paycraft_period_year
import com.mobilebytelabs.paycraft.model.BillingPlan
import com.mobilebytelabs.paycraft.model.BillingState
import com.mobilebytelabs.paycraft.model.Product
import com.mobilebytelabs.paycraft.model.ProductMapper
import com.mobilebytelabs.paycraft.model.advertisedTrialDays
import com.mobilebytelabs.paycraft.model.laneAwareDisplayPrice
import com.mobilebytelabs.paycraft.model.sessionDisplayPriceFormatted
import com.mobilebytelabs.paycraft.presentation.CheckoutEmailBottomSheet
import com.mobilebytelabs.paycraft.presentation.CheckoutEmailPromptContent
import com.mobilebytelabs.paycraft.presentation.PaywallStateHost
import com.mobilebytelabs.paycraft.presentation.PaywallTemplate
import com.mobilebytelabs.paycraft.presentation.ProviderBottomSheet
import com.mobilebytelabs.paycraft.presentation.ProviderPickerContent
import com.mobilebytelabs.paycraft.presentation.tree.BuiltInPaywallSeeds
import com.mobilebytelabs.paycraft.presentation.tree.PackagePrice
import com.mobilebytelabs.paycraft.presentation.tree.PaywallTreeParser
import com.mobilebytelabs.paycraft.presentation.tree.PaywallWorkflow
import com.mobilebytelabs.paycraft.presentation.tree.RenderContext
import com.mobilebytelabs.paycraft.presentation.tree.defaultSelectedRole
import com.mobilebytelabs.paycraft.presentation.tree.monthlyEquivalent
import com.mobilebytelabs.paycraft.presentation.tree.monthlyEquivalentNote
import com.mobilebytelabs.paycraft.presentation.tree.packageRoles
import com.mobilebytelabs.paycraft.presentation.tree.savingsVersusMonthly
import com.mobilebytelabs.paycraft.provider.StripeProvider
import com.mobilebytelabs.paycraft.ui.components.ConfigUnavailable
import com.mobilebytelabs.paycraft.ui.components.PaywallErrorBanner
import com.mobilebytelabs.paycraft.ui.components.PaywallFrame
import com.mobilebytelabs.paycraft.ui.components.PaywallTopBar
import com.mobilebytelabs.paycraft.ui.components.PlansUnavailable
import com.mobilebytelabs.paycraft.ui.components.StaleConfigNotice
import com.mobilebytelabs.paycraft.ui.components.skeleton.PaywallSkeleton
import com.mobilebytelabs.paycraft.ui.survey.ExitSurveyContent
import com.mobilebytelabs.paycraft.ui.survey.ExitSurveyMessageContent
import com.mobilebytelabs.paycraft.ui.survey.WinbackOfferContent
import com.mobilebytelabs.paycraft.ui.theme.PayCraftTheme
import com.mobilebytelabs.paycraft.ui.theme.PayCraftThemeProvider
import org.jetbrains.compose.resources.stringResource
import org.koin.compose.koinInject
import org.koin.compose.viewmodel.koinViewModel

/**
 * v2 cloud-driven paywall surface — the **single paywall path** for the PayCraft SDK
 * (Phase-2 clean-SDK consolidation, AC-4).
 *
 * Reads tenant config from [LocalPayCraftConfig] (falling back to [PayCraft.suiteConfigFlow]
 * for callers that haven't wrapped with a CompositionLocalProvider), resolves the
 * [PaywallTemplate] enum from `paywall.template` (defaulting to
 * [PaywallTemplate.BRANDED_STACK], the production-grade template that covers every
 * [com.mobilebytelabs.paycraft.model.BillingState] branch including
 * [com.mobilebytelabs.paycraft.model.BillingState.DeviceConflict] and
 * [com.mobilebytelabs.paycraft.model.BillingState.OwnershipVerified]), maps cloud
 * [com.mobilebytelabs.paycraft.config.ProductDto] into the SDK sealed [Product] hierarchy,
 * wraps in [PayCraftThemeProvider] with the live [SuiteConfig] so cloud `theme_jsonb`
 * / `primary_color` overrides win over the host `MaterialTheme.colorScheme` (else
 * host-inherit), and dispatches to the template's `render()`.
 *
 * All the surface chrome the retired v1 [PayCraftPaywall.kt] `v1 hand-built content branch`
 * used to own — the close-button top bar (Scaffold), the test-mode chip, the
 * snackbar host, the provider-picker bottom sheet, and the modal restore sheet —
 * live inside this composable so every downstream public composable
 * ([PayCraftPaywall], [PayCraftPaywallSheet], [BannerPaywall], [PayCraftPlanBanner]'s
 * inline variant, [PayCraftRestore]'s paywall-integrated variant,
 * [PayCraftPremiumGuard]'s inline variant, [PayCraftCheckoutSuccessSheet]'s
 * post-success upsell variant) delegates through this ONE path.
 *
 * Product picks bridge to the existing [PayCraftPaywallAction.SelectPlan] flow via
 * [Product.toBillingPlan] until sub-plan 05's provider-picker work adds a v2-native
 * SelectProduct action.
 *
 * @param onDismiss  Invoked when the paywall's viewmodel emits
 *                   [PayCraftPaywallEvent.Dismissed] (close-button tap, sheet dismiss,
 *                   or a successful restore that navigates away).
 * @param displayMode [DisplayMode.FullScreen] renders a top-bar-plus-template scaffold;
 *                    [DisplayMode.Banner] renders the compact status-strip [BannerPaywall]
 *                    that shares the same [PayCraftPaywallViewModel] state.
 * @param modifier   Optional modifier applied to the root surface.
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun PayCraftPaywallComposable(
    onDismiss: () -> Unit = {},
    displayMode: DisplayMode = DisplayMode.FullScreen,
    modifier: Modifier = Modifier,
    surfaceMode: PayCraftSurfaceMode = PayCraftSurfaceMode.FullScreen,
) {
    // Resolved here, not as a `viewModel: … = koinViewModel()` parameter. The ViewModel is the
    // SDK's own MVI engine — paywall state, checkout dispatch, restore sheet — and a consumer
    // substituting one would be reimplementing the paywall, not configuring it. It is `internal` for
    // the same reason, so the type no longer appears in public API at all.
    rememberPayCraftUiModule()
    val viewModel: PayCraftPaywallViewModel = koinViewModel()
    val state by viewModel.state.collectAsStateWithLifecycle()
    val snackbarHostState = remember { SnackbarHostState() }

    // The ViewModel is host-scoped and outlives this surface; whatever closed it, the next open must
    // start on the paywall — not on a restore sheet or provider picker left up from last time.
    DisposableEffect(viewModel) {
        onDispose { viewModel.dispatch(PayCraftPaywallAction.SurfaceClosed) }
    }

    // Paywall analytics: each time the full paywall appears (the banner strip is not a paywall view).
    LaunchedEffect(viewModel) {
        if (displayMode == DisplayMode.FullScreen) viewModel.onShown()
    }

    LaunchedEffect(viewModel.events) {
        viewModel.events.collect { event ->
            when (event) {
                is PayCraftPaywallEvent.Dismissed -> onDismiss()
                is PayCraftPaywallEvent.ErrorOccurred -> snackbarHostState.showSnackbar(event.message)
                else -> {}
            }
        }
    }

    // Config resolution — CompositionLocal (test/host-supplied) wins over the live cloud
    // flow; both fall through to null so PayCraftThemeProvider host-inherits when nothing
    // is configured yet (cold start). Reactive: a dashboard edit publishes on the flow
    // and the paywall recomposes without a cold relaunch (AC-3).
    val liveConfig = LocalPayCraftConfig.current ?: PayCraft.suiteConfigFlow.collectAsState().value

    // Footer affordances the templates render but cannot wire themselves (they receive no action
    // channel). Privacy/Terms open the tenant's configured URLs; Restore drives the SDK action.
    val uriHandler = LocalUriHandler.current
    val privacyUrl = liveConfig?.paywall?.privacyUrl
    val termsUrl = liveConfig?.paywall?.termsUrl
    val footerActions = remember(privacyUrl, termsUrl, uriHandler, viewModel) {
        PayCraftPaywallFooterActions(
            onOpenPrivacy = {
                privacyUrl?.takeIf { it.isNotBlank() }?.let { runCatching { uriHandler.openUri(it) } }
            },
            onOpenTerms = {
                termsUrl?.takeIf { it.isNotBlank() }?.let { runCatching { uriHandler.openUri(it) } }
            },
            onRestore = { viewModel.dispatch(PayCraftPaywallAction.OpenRestoreSheet) },
        )
    }

    CompositionLocalProvider(
        LocalPayCraftSurfaceMode provides surfaceMode,
        LocalPayCraftPaywallFooterActions provides footerActions,
        // PUBLISH the resolved config downward. It was only ever READ here (as a host override) and
        // never provided, so `LocalPayCraftConfig.current` was null everywhere below — which made
        // the frame's footer unable to see `terms_url`/`privacy_url` that this very function had
        // just read, and silently disabled the tree's config enrichment in `PaywallStateHost`,
        // whose `enrichFromConfig` branch reads the same local.
        LocalPayCraftConfig provides liveConfig,
    ) {
        PayCraftThemeProvider(config = liveConfig) {
            val sheetTarget = state.providerSheetTarget
            val emailPrompt = state.checkoutEmailPrompt
            val restoreVisible = state.isRestoreSheetVisible

            // A secondary surface (provider picker / restore) is showing. How we present it depends
            // entirely on whether WE are already inside a modal window:
            //  - Sheet mode  → swap it into the SAME sheet. Opening a second ModalBottomSheet from
            //    inside one stacks two scrims and two windows (UI-3), which is what made the host
            //    app disappear behind an opaque layer.
            //  - FullScreen  → we are a screen, not a sheet, so a real modal sheet on top is right.
            val survey by viewModel.survey.collectAsStateWithLifecycle()
            val secondary: (@Composable () -> Unit)? = when {
                // The exit survey replaces the paywall in place — in a sheet AND full screen (it is part of
                // closing, not a separate surface to stack).
                survey != null -> {
                    {
                        when (val sv = survey) {
                            is ExitSurveyUi.Asking -> ExitSurveyContent(
                                cfg = sv.cfg,
                                sending = sv.sending,
                                onAnswer = viewModel::onSurveyAnswer,
                                onSkip = viewModel::closeSurvey,
                            )

                            is ExitSurveyUi.OfferShown -> WinbackOfferContent(
                                offer = sv.offer,
                                plan = sv.plan,
                                onClaim = viewModel::onClaimOffer,
                                onDecline = viewModel::closeSurvey,
                            )

                            is ExitSurveyUi.MessageShown -> ExitSurveyMessageContent(
                                message = sv.text,
                                onBack = viewModel::onSurveyBack,
                                onClose = viewModel::closeSurvey,
                            )

                            null -> {}
                        }
                    }
                }

                sheetTarget != null -> {
                    {
                        ProviderPickerContent(
                            providers = state.providerSheetProviders,
                            selectedPlan = sheetTarget,
                            maxVisible = 4,
                            onProviderPicked = { provider ->
                                viewModel.dispatch(
                                    PayCraftPaywallAction.CheckoutWithProvider(sheetTarget, provider),
                                )
                            },
                            onDismiss = { viewModel.dispatch(PayCraftPaywallAction.DismissProviderSheet) },
                        )
                    }
                }

                emailPrompt != null -> {
                    {
                        CheckoutEmailPromptContent(
                            plan = emailPrompt.plan,
                            error = state.emailError,
                            onSubmit = { viewModel.dispatch(PayCraftPaywallAction.SubmitCheckoutEmail(it)) },
                            onCancel = { viewModel.dispatch(PayCraftPaywallAction.DismissCheckoutEmailPrompt) },
                        )
                    }
                }

                restoreVisible -> {
                    {
                        PayCraftRestoreContent(
                            billingManager = koinInject(),
                            onCancel = { viewModel.dispatch(PayCraftPaywallAction.CloseRestoreSheet) },
                            onSuccess = { viewModel.dispatch(PayCraftPaywallAction.CloseRestoreSheet) },
                        )
                    }
                }

                else -> null
            }

            if (secondary != null && (surfaceMode == PayCraftSurfaceMode.Sheet || survey != null)) {
                // ONE modal window: the secondary surface replaces the paywall body in place.
                secondary()
            } else {
                PayCraftPaywallBody(
                    state = state,
                    config = liveConfig,
                    displayMode = displayMode,
                    surfaceMode = surfaceMode,
                    snackbarHostState = snackbarHostState,
                    onDismiss = onDismiss,
                    onAction = viewModel::dispatch,
                    onDefaultPlan = viewModel::applyDefaultPlan,
                    modifier = modifier,
                )
            }

            if (surfaceMode == PayCraftSurfaceMode.FullScreen) {
                // Provider-picker modal — floats above every display mode so a plan tap in either
                // FullScreen or Banner mode surfaces the picker uniformly.
                if (sheetTarget != null) {
                    ProviderBottomSheet(
                        providers = state.providerSheetProviders,
                        selectedPlan = sheetTarget,
                        maxVisible = 4,
                        onProviderPicked = { provider ->
                            viewModel.dispatch(
                                PayCraftPaywallAction.CheckoutWithProvider(sheetTarget, provider),
                            )
                        },
                        onDismiss = { viewModel.dispatch(PayCraftPaywallAction.DismissProviderSheet) },
                    )
                }

                // Email prompt — a server-minted checkout with no known address asks for one here.
                if (emailPrompt != null) {
                    CheckoutEmailBottomSheet(
                        plan = emailPrompt.plan,
                        error = state.emailError,
                        onSubmit = { viewModel.dispatch(PayCraftPaywallAction.SubmitCheckoutEmail(it)) },
                        onCancel = { viewModel.dispatch(PayCraftPaywallAction.DismissCheckoutEmailPrompt) },
                    )
                }

                // Restore-purchases modal — triggered by the legal-footer RESTORE link (via
                // PayCraftPaywallAction.OpenRestoreSheet) or by the host opening it directly.
                // OAuth handlers stay null at the SDK layer — consumer apps wire them via the
                // PayCraftPaywallSheet / PayCraftPaywall overloads.
                PayCraftRestore(
                    visible = restoreVisible,
                    alreadySubscribedEmail = state.alreadySubscribedEmail,
                    onDismiss = { viewModel.dispatch(PayCraftPaywallAction.CloseRestoreSheet) },
                )
            }
        }
    }
}

/**
 * The paywall body — Banner strip, or the Scaffold render path (close-button top bar + optional
 * test-mode chip + [PaywallTemplate.render], BrandedStackTemplate by default).
 *
 * Extracted so [PayCraftPaywallComposable] can choose between paywall body and a secondary
 * surface without duplicating the display-mode branch.
 */
@Composable
private fun PayCraftPaywallBody(
    state: PayCraftPaywallState,
    config: SuiteConfig?,
    displayMode: DisplayMode,
    surfaceMode: PayCraftSurfaceMode,
    snackbarHostState: SnackbarHostState,
    onDismiss: () -> Unit,
    onAction: (PayCraftPaywallAction) -> Unit,
    onDefaultPlan: (BillingPlan) -> Unit,
    modifier: Modifier = Modifier,
) {
    when (displayMode) {
        DisplayMode.Banner -> BannerPaywall(
            state = state.billingState,
            onTap = onDismiss,
            modifier = modifier,
        )

        DisplayMode.FullScreen -> PayCraftPaywallSurface(
            state = state,
            config = config,
            snackbarHostState = snackbarHostState,
            onAction = onAction,
            onDefaultPlan = onDefaultPlan,
            surfaceMode = surfaceMode,
            modifier = modifier,
        )
    }
}

/**
 * Scaffold render path for [DisplayMode.FullScreen].
 *
 * [surfaceMode] decides who owns bounds and background, and it is the whole fix for the
 * "paywall goes blank behind the sheet" bug:
 *  - [PayCraftSurfaceMode.FullScreen] — we own the window: `fillMaxSize()` + an opaque container.
 *  - [PayCraftSurfaceMode.Sheet] — the hosting [androidx.compose.material3.ModalBottomSheet] owns
 *    bounds, shape, background AND scrim. We fill width, wrap height (capped so a tall paywall
 *    still leaves the host visible above the sheet), and keep the container TRANSPARENT. A
 *    `fillMaxSize()` + opaque container here expands the sheet to the full window and paints over
 *    the scrim, which is exactly what made the background go blank.
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun PayCraftPaywallSurface(
    state: PayCraftPaywallState,
    config: SuiteConfig?,
    snackbarHostState: SnackbarHostState,
    onAction: (PayCraftPaywallAction) -> Unit,
    /** The design's pre-selected plan — applied without counting as the buyer's choice (no `paycraft_plan_select`). */
    onDefaultPlan: (BillingPlan) -> Unit,
    surfaceMode: PayCraftSurfaceMode,
    modifier: Modifier = Modifier,
) {
    val isSheet = surfaceMode == PayCraftSurfaceMode.Sheet
    val sizing = if (isSheet) {
        Modifier.fillMaxWidth().wrapContentHeight().heightIn(max = SHEET_MAX_HEIGHT)
    } else {
        Modifier.fillMaxSize()
    }
    Scaffold(
        modifier = modifier
            .then(sizing)
            .testTag(PayCraftTestTags.PAYWALL_SCREEN),
        // Sheet callers set zero insets so the sheet handles insets itself. FULL-SCREEN callers own
        // the window, so they must honour `safeDrawing` — without it the footer renders UNDER the
        // gesture bar (observed on a device: "Powered by PayCraft" half-clipped by the nav pill,
        // while a screenshot of the same frame looked fine because the pill is drawn by the system).
        contentWindowInsets = if (isSheet) WindowInsets(0.dp) else WindowInsets.safeDrawing,
        containerColor = if (isSheet) Color.Transparent else MaterialTheme.colorScheme.surface,
        // Chromeless: the circular close (X) only — the tree renders its own hero.
        topBar = { PaywallTopBar(onClose = { onAction(PayCraftPaywallAction.Dismiss) }) },
        snackbarHost = { SnackbarHost(snackbarHostState) },
    ) { innerPadding ->
        val isTestMode = (PayCraft.config?.provider as? StripeProvider)?.isTestMode == true
        val contentSizing = if (isSheet) Modifier.fillMaxWidth() else Modifier.fillMaxSize()
        Column(modifier = contentSizing.padding(innerPadding)) {
            if (isTestMode) {
                Box(
                    modifier = Modifier
                        .fillMaxWidth()
                        .background(Color(0xFFFF6F00))
                        .padding(horizontal = 16.dp, vertical = 6.dp),
                    contentAlignment = Alignment.Center,
                ) {
                    Text(
                        text = stringResource(Res.string.paycraft_paywall_test_mode),
                        style = MaterialTheme.typography.labelSmall,
                        color = Color.White,
                        fontWeight = FontWeight.Bold,
                        textAlign = TextAlign.Center,
                    )
                }
            }
            // Plan cards come from the cloud /config fetch ([PayCraft.suiteConfigFlow]),
            // which resolves on a SEPARATE signal from [BillingState]. On cold start the
            // billing manager can resolve Loading → Free (no saved email) BEFORE /config
            // products arrive — so `config == null` while `state.billingState` is already
            // Free. Rendering the template's Free branch then would show BrandedStackFree
            // with an empty ProductList + disabled Continue button and NO shimmer.
            //
            // Treat "cloud config not yet resolved" (config == null) as products-still-
            // loading and render the SAME layout-matched [PaywallSkeleton] the
            // BillingState.Loading branch uses, until the config flow republishes non-null
            // (products load "in realtime" via the collectAsState above). Premium buyers
            // are exempt — their status renders without any product/config. A warm cache
            // (config already non-null) never forces the skeleton, so there is no flash;
            // once config resolves non-null the real content renders even if products is
            // genuinely empty (a real empty-state, not loading).
            // The skeleton is now gated on the RESILIENCE OUTCOME, not on `config == null`.
            //
            // `config == null` meant four different things — never fetched, fetch in flight, HTTP
            // error, and offline — and rendered a spinner for all of them. Three of those are
            // terminal, so the spinner never went away; on a host that gates onboarding behind the
            // paywall, that stranded the user inside a shipped app. Loading is the only outcome a
            // spinner is honest for.
            val configResult by PayCraft.configResultFlow.collectAsState()
            val productsLoading = configResult.isLoading &&
                config == null &&
                state.billingState !is BillingState.Premium
            val surface = PayCraftTheme.colors.surface
            val openRestore = { onAction(PayCraftPaywallAction.OpenRestoreSheet) }
            if (productsLoading) {
                PaywallFrame(background = surface, centerContent = false) { PaywallSkeleton(planCount = 3) }
            } else if (config == null && state.billingState !is BillingState.Premium) {
                // Every layer failed and there is nothing to price. Say so, and offer retry only
                // when the failure might actually be transient.
                PaywallFrame(background = surface, centerContent = true) {
                    ConfigUnavailable(
                        result = configResult,
                        onRetry = { onAction(PayCraftPaywallAction.RefreshStatus) },
                        // Non-retryable failures would otherwise leave the user with no action at all;
                        // Dismiss travels the normal path (VM -> Dismissed event -> host's onDismiss).
                        onDismiss = { onAction(PayCraftPaywallAction.Dismiss) },
                        // A buyer who already paid can recover their entitlement without a catalogue.
                        onRestore = openRestore,
                    )
                }
            } else {
                val template = PaywallTemplate.parse(config?.paywall?.template.orEmpty())
                val products: List<Product> = config?.products?.let(ProductMapper::paywallProducts) ?: emptyList()

                // Config is healthy but there is nothing to sell — a new tenant, or store products
                // not published yet. Rendering the template here produces a paywall with a hero, no
                // plan cards and a CTA that cannot do anything: a silent dead end that looks like a
                // layout bug. Say what is actually true instead. (Premium users still get their
                // template below — they have an entitlement to see even with no plans on offer.)
                // ── D7: tree-else-template ──────────────────────────────────────────────────
                // A published component tree wins over the `template` enum. Decided HERE rather than
                // inside a template, because the question is "which renderer", not "how does this
                // template draw" — and the fallback must stay reachable: a tree that fails to parse
                // lands on the template path instead of an empty screen.
                //
                // remember(json) so a dashboard edit arriving on the config flow re-parses, while
                // scroll and recomposition do not.
                val treeWorkflow = remember(config?.paywall?.workflow) {
                    config?.paywall?.workflow?.let { PaywallTreeParser.parse(it.toString()) }
                }

                // The tenant's published tree, else the bundled seed for the template they chose.
                // `paywall.template` is a SEED SELECTION now, not a second rendering path: the four
                // Kotlin templates it used to dispatch to were one state machine plus four layouts,
                // and both halves live elsewhere — the machine in PaywallStateHost, the layouts in
                // composeResources. A tenant who published a tree is unaffected; one who never did
                // gets the same design, rendered by the renderer instead of by a hand-written twin.
                var seedWorkflow by remember(template) { mutableStateOf<PaywallWorkflow?>(null) }
                LaunchedEffect(template) { seedWorkflow = BuiltInPaywallSeeds.workflow(template) }
                val effectiveWorkflow = treeWorkflow ?: seedWorkflow

                // The tree's authored default selection, applied ONCE. The ViewModel preselects
                // "popular, else first" with no knowledge of the tree; when an author marked a
                // different package as the default, that mark is the more specific intent and wins.
                // Applied through SelectPlan rather than by styling the card, so what is RINGED and
                // what `Continue` BUYS can never disagree — the failure mode of a display-only fix.
                // EFFECTIVE, not `treeWorkflow`. This read the tenant's tree only — written before
                // the built-in seed became the render path, and never updated when D3 made seeds the
                // fallback for everyone. The result on a real app (cappy, no published tree): the
                // paywall opened with NOTHING selected, so the first tap on Continue bought whatever
                // the ViewModel had guessed. The ring and the charge could disagree — the exact
                // failure this block exists to prevent.
                val authoredDefaultRole = remember(effectiveWorkflow) {
                    effectiveWorkflow?.defaultSelectedRole()
                }
                val appliedDefault = remember(effectiveWorkflow) { mutableStateOf(false) }
                LaunchedEffect(effectiveWorkflow, authoredDefaultRole, products.size) {
                    if (appliedDefault.value || authoredDefaultRole == null || products.isEmpty()) {
                        return@LaunchedEffect
                    }
                    config?.productForRole(authoredDefaultRole)
                        ?.let { dto -> products.firstOrNull { it.id == dto.id } }
                        ?.let { onDefaultPlan(it.toBillingPlan(config)) }
                    // Marked applied either way: a role with no matching product is an authoring
                    // mistake, and retrying it every recomposition would fight the user's own taps.
                    appliedDefault.value = true
                }

                // Selection is read back out of `selectedPlan` by matching the plan id to the role's
                // product, because the ViewModel owns selection in BillingPlan terms and the tree
                // speaks roles. Translating here keeps both sides unchanged.
                val selectedRole = effectiveWorkflow?.let { wf ->
                    config?.let { cfg ->
                        wf.packageRoles().firstOrNull { role ->
                            cfg.productForRole(role)?.id == state.selectedPlan?.id
                        }
                    }
                }

                if (products.isEmpty() && state.billingState !is BillingState.Premium) {
                    PaywallFrame(background = surface, centerContent = true) {
                        PlansUnavailable(
                            onDismiss = { onAction(PayCraftPaywallAction.Dismiss) },
                            onRestore = openRestore,
                        )
                    }
                } else {
                    // AC-21: a warm cache offline renders last week's prices. Saying nothing would
                    // present them as current, which is the one thing a paywall must not do.
                    //
                    // THE TREE PAYWALL HAD NO ERROR SURFACE AT ALL. The ViewModel sets `errorMessage` /
                    // `emailError` on every checkout failure and nothing in this render path displayed
                    // either — a buyer tapped Continue and the screen did not change by one pixel, which
                    // is indistinguishable from a dead button.
                    //
                    // Both render as the frame's BANNER: inside the scroll, above the paywall body, so
                    // they are on screen where the buyer is looking (appended below the tree, the failure
                    // sat beneath RESTORE — off-screen on a phone). The body is tenant-authored and cannot
                    // be relied on to have a slot for this.
                    val stale = configResult.isStale
                    val failure = state.errorMessage ?: state.emailError
                    val banner: (@Composable () -> Unit)? = if (stale || failure != null) {
                        {
                            if (stale) {
                                StaleConfigNotice(
                                    ageSeconds = (configResult as? ConfigResult.Stale)?.ageSeconds ?: 0L,
                                    onRetry = { onAction(PayCraftPaywallAction.RefreshStatus) },
                                )
                            }
                            if (failure != null) {
                                // No retry link: the CTA right below IS the retry.
                                PaywallErrorBanner(
                                    text = failure,
                                    onRetry = null,
                                    modifier = Modifier.testTag(PayCraftTestTags.CHECKOUT_ERROR),
                                )
                            }
                        }
                    } else {
                        null
                    }

                    // The card's cadence line, localized here because the price lambda is not composable.
                    val periodLabels = mapOf(
                        Product.Subscription.Interval.WEEK to stringResource(Res.string.paycraft_period_week),
                        Product.Subscription.Interval.MONTH to stringResource(Res.string.paycraft_period_month),
                        Product.Subscription.Interval.QUARTER to stringResource(Res.string.paycraft_period_quarter),
                        Product.Subscription.Interval.SEMIANNUAL to
                            stringResource(Res.string.paycraft_period_semiannual),
                        Product.Subscription.Interval.YEAR to stringResource(Res.string.paycraft_period_year),
                    )
                    val oneTimeLabel = stringResource(Res.string.paycraft_period_lifetime)
                    val perMonthSuffix = stringResource(Res.string.paycraft_period_month_short)

                    PaywallStateHost(
                        state = state.billingState,
                        workflow = effectiveWorkflow,
                        context = RenderContext(
                            locale = effectiveWorkflow?.localizations?.keys?.firstOrNull() ?: "en_US",
                            // An intro offer exists when the catalogue carries a Trial product.
                            // `Product` is a sealed hierarchy — trials are their own variant, not a
                            // nullable field on Subscription.
                            hasIntroOffer = products.any { it is Product.Trial },
                            selectedPackageRole = selectedRole,
                            // Only the roles this tenant's catalogue can actually price. A tree may
                            // author more plans than a given tenant sells; the unsold ones do not
                            // render rather than sitting inert on the paywall.
                            // Roles this catalogue can price — but NEVER an empty set. An empty
                            // filter hides every plan, which is a paywall with a headline, a CTA
                            // and nothing to buy. If nothing resolves, the honest state is "I
                            // cannot tell what is on offer", and showing the authored plans beats
                            // showing none: worst case a price is missing, versus no way to
                            // subscribe at all. (The `products.isEmpty()` branch above already
                            // covers a genuinely empty catalogue.)
                            availableRoles = effectiveWorkflow
                                ?.packageRoles()
                                ?.filter { role ->
                                    config?.productForRole(role)?.let { dto ->
                                        products.any { it.id == dto.id }
                                    } == true
                                }
                                ?.toSet()
                                ?.takeIf { it.isNotEmpty() },
                        ),
                        priceFor = { role ->
                            config?.productForRole(role)?.let { dto ->
                                products.firstOrNull { it.id == dto.id }?.let { product ->
                                    val plan = product.toBillingPlan(config)
                                    PackagePrice(
                                        display = plan.price,
                                        // The template's "$3.49 / mo billed annually" line. Derived,
                                        // never authored — an authored note goes stale the moment a
                                        // price or storefront changes, and stale pricing on a paywall
                                        // is the one error that costs money in both directions.
                                        perPeriodNote = product.monthlyEquivalentNote(),
                                        savingsPercent = product.savingsVersusMonthly(products),
                                        // Same principle as perPeriodNote: DERIVED from the
                                        // catalogue, never authored. The published cappy paywall
                                        // spelled "7-day free trial" in its copy while the
                                        // catalogue said 14 — and the copy is what the buyer read.
                                        // ...and the STORE outranks the catalogue on a native lane: Play only
                                        // offers this shopper a trial if they never subscribed, so the
                                        // catalogue's 14 days would promise what the store sheet won't give.
                                        trialDays = product.advertisedTrialDays(
                                            config,
                                            dto.trialDurationDays?.takeIf { dto.trialEnabled },
                                        ),
                                        periodLabel = when (product) {
                                            is Product.Subscription ->
                                                product.monthlyEquivalent()?.let { "${it.format()} $perMonthSuffix" }
                                                    ?: periodLabels[product.interval]

                                            is Product.Lifetime -> oneTimeLabel

                                            is Product.Trial -> null
                                        },
                                    )
                                }
                            }
                        },
                        onSelectPackage = { role ->
                            config?.productForRole(role)?.let { dto ->
                                products.firstOrNull { it.id == dto.id }?.let { product ->
                                    onAction(PayCraftPaywallAction.SelectPlan(product.toBillingPlan(config)))
                                }
                            }
                        },
                        onPurchase = { onAction(PayCraftPaywallAction.Subscribe) },
                        onRestore = { onAction(PayCraftPaywallAction.OpenRestoreSheet) },
                        onRetry = { onAction(PayCraftPaywallAction.RefreshStatus) },
                        onAction = onAction,
                        // v1 `valueProps`/`popularPlanSku` are carried into a BUILT-IN SEED only.
                        // A tenant who authored a tree already said what their paywall contains.
                        enrichFromConfig = treeWorkflow == null,
                        banner = banner,
                    )
                }
            }
        }
    }
}

/**
 * Bridge a v2 [Product] to the v1 [BillingPlan] sealed-interface flow used by the
 * existing viewmodel. Handles the pre-init cold-cache path (config = null) by
 * falling through to the product's own base-price format.
 */
private fun Product.toBillingPlan(config: SuiteConfig?): BillingPlan {
    val dtoMatch = config?.products?.firstOrNull { it.id == this.id }
    // ONE price rule for the whole card. This used to take `resolvedPrice` directly, while the
    // per-month anchor in ProductList resolved through `displayPrice` (native-store-first) — opposite
    // precedence, so a razorpay-bound plan rendered "₹1259" here and "$3.49 / mo" one line below.
    // `laneAwareDisplayPrice` is the single rule: the native store price counts only on a native
    // lane, so the two lines cannot disagree.
    val resolvedMoney = if (this is Product.Trial) null else laneAwareDisplayPrice(config)
    val priceLabel = when (this) {
        is Product.Trial -> "Free"
        else -> resolvedMoney?.format() ?: sessionDisplayPriceFormatted().orEmpty()
    }
    val intervalLabel = when (this) {
        is Product.Subscription -> when (interval) {
            Product.Subscription.Interval.WEEK -> "week"
            Product.Subscription.Interval.MONTH -> "month"
            Product.Subscription.Interval.QUARTER -> "quarter"
            Product.Subscription.Interval.SEMIANNUAL -> "6mo"
            Product.Subscription.Interval.YEAR -> "year"
        }

        is Product.Trial -> "trial"

        is Product.Lifetime -> "lifetime"
    }
    val trialDays = (this as? Product.Trial)?.durationDays
    return BillingPlan(
        id = id,
        // Carry the SKU explicitly. `id` here is the product UUID, while every per-product
        // provider map (payment links included) is keyed by sku — so a plan built on this path
        // used to miss every checkout URL and report the link as missing.
        sku = sku,
        name = displayName,
        price = priceLabel,
        // Carry the currency of the price we just formatted. `BillingPlan.currency` defaults to
        // "USD" and this path never set it, so a plan displaying "₹1259" still reported currency
        // USD — and every consumer that reads the FIELD rather than the string diverged from what
        // the buyer saw: the per-month anchor rendered "$3.49 / mo" under a ₹ headline, and the
        // checkout-link lookup asked for a currency the card never showed.
        currency = resolvedMoney?.currency ?: (this as? Product.Subscription)?.basePrice?.currency
            ?: (this as? Product.Lifetime)?.basePrice?.currency ?: "USD",
        interval = intervalLabel,
        rank = displayOrder,
        // Carry the package ROLE so a consumer can ask which TIER this plan is without hardcoding
        // the answer. `rank` is DISPLAY order and is not a tier — two plans can share a tier and
        // differ in rank (monthly/annual of the same role), which is exactly why the two are
        // separate fields rather than one.
        roleIdentifier = config?.roleForSku(sku),
        trialDays = trialDays,
        // The CTA transacts on THIS plan, so the binding must travel with it. Omitting it here is
        // what made every native purchase impossible while the server, RPC, /config and DTO all
        // carried the data correctly — `dtoMatch` is already resolved above for pricing.
        storeBinding = dtoMatch?.storeBinding,
    )
}

/**
 * Height ceiling for the paywall when hosted in a bottom sheet. Leaves a strip of the host app
 * (and its scrim) visible above the sheet, so it reads as a sheet over the app rather than an
 * opaque takeover — even when the template's content is taller than the screen.
 */
private val SHEET_MAX_HEIGHT = 720.dp
