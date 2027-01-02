package com.mobilebytelabs.paycraft.ui

import com.mobilebytelabs.paycraft.PayCraft
import com.mobilebytelabs.paycraft.PayCraftBackend
import com.mobilebytelabs.paycraft.PayCraftPlatform
import com.mobilebytelabs.paycraft.analytics.AttemptTracker
import com.mobilebytelabs.paycraft.analytics.PayCraftEvent
import com.mobilebytelabs.paycraft.analytics.PayCraftEventName
import com.mobilebytelabs.paycraft.analytics.code
import com.mobilebytelabs.paycraft.config.PriceDto
import com.mobilebytelabs.paycraft.config.ProductDto
import com.mobilebytelabs.paycraft.config.ProviderDto
import com.mobilebytelabs.paycraft.config.StoreBinding
import com.mobilebytelabs.paycraft.config.SuiteConfig
import com.mobilebytelabs.paycraft.core.FakeBillingManager
import com.mobilebytelabs.paycraft.model.BillingPlan
import com.mobilebytelabs.paycraft.network.CheckoutInitiateClient
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.test.UnconfinedTestDispatcher
import kotlinx.coroutines.test.resetMain
import kotlinx.coroutines.test.setMain
import kotlin.test.AfterTest
import kotlin.test.BeforeTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue

/**
 * "Choose how to pay" on the web lane (Reels Downloader iOS, 2026-12-04):
 *
 *  - Razorpay from the sheet always failed. A Razorpay subscription has no reusable link by design, and the
 *    provider path was link-only — it threw on the empty map and the buyer saw the generic error. The pick now
 *    takes the SAME server-minted checkout the primary binding takes, with the server's refusal shown as written.
 *  - Razorpay plans exist in INR only, so the sheet hides a provider that cannot charge the buyer's currency: a US
 *    buyer sees Stripe alone (and, being single, no sheet — AutoSkipWhenSingle), an Indian buyer both.
 */
class ProviderCheckoutPathTest {

    private val events = mutableListOf<PayCraftEvent>()
    private val opened = mutableListOf<String>()
    private var minted = 0
    private val attempts = AttemptTracker(now = { 7L }, newId = { "att-${minted++}" }, platform = { "desktop" }) {
        events += it
    }

    private fun tracker() = PaywallFunnelTracker(emit = {
        events += it
    }, now = { 7L }, attempts = attempts, attemptEnded = {})

    private fun vm(billing: FakeBillingManager = FakeBillingManager()) =
        PayCraftPaywallViewModel(billing).also { it.funnel = tracker() }

    private val stripeLinks = mapOf(
        "pro-monthly" to mapOf("USD" to "https://buy.stripe.com/usd", "INR" to "https://buy.stripe.com/inr"),
    )
    private val stripe = ProviderDto("stripe", testPaymentLinksBySku = stripeLinks, livePaymentLinksBySku = stripeLinks)
    private val razorpay = ProviderDto("razorpay")
    private val paypal = ProviderDto("paypal") // configured, but no link and no price anywhere

    /** The Reels catalogue row as `/config` serves it: Stripe prices in USD + INR, a Razorpay plan in INR only. */
    private fun product(shownCurrency: String) = ProductDto(
        id = "p-monthly",
        sku = "pro-monthly",
        type = "subscription",
        displayName = "Pro Monthly",
        interval = "month",
        basePriceCents = 999,
        baseCurrency = "USD",
        resolvedPrice = PriceDto(999, shownCurrency, "base"),
        storeBinding = StoreBinding("stripe_card", "price_usd"),
        stripePriceIdsByCurrency = mapOf("USD" to "price_usd", "INR" to "price_inr"),
        stripePriceIdsByCurrencyTest = mapOf("USD" to "price_usd_t", "INR" to "price_inr_t"),
        razorpayPlanIdsByCurrency = mapOf("INR" to "plan_live"),
        razorpayPlanIdsByCurrencyTest = mapOf("INR" to "plan_test"),
    )

    private fun boot(shownCurrency: String) {
        PayCraft.initialize(
            apiKey = "pk_test_provider-path",
            backend = PayCraftBackend.Mock(
                staticConfig = SuiteConfig(
                    tenantId = "t-provider-path",
                    products = listOf(product(shownCurrency)),
                    providers = listOf(stripe, razorpay, paypal),
                ),
            ),
        )
    }

    private val plan: BillingPlan get() = PayCraft.config!!.plans.single()

    @BeforeTest fun setUp() {
        Dispatchers.setMain(UnconfinedTestDispatcher())
        PayCraft.urlOpener = { url, onResult ->
            opened += url
            onResult(true)
        }
        PayCraft.serverCheckoutOverride = null
    }

    @AfterTest fun tearDown() {
        Dispatchers.resetMain()
        PayCraft.urlOpener = { url, onResult -> PayCraftPlatform.openUrl(url, onResult) }
        PayCraft.serverCheckoutOverride = null
    }

    // ── the currency gate ────────────────────────────────────────────────────────────────────────

    @Test fun a_us_buyer_is_offered_stripe_only_and_an_indian_buyer_stripe_and_razorpay() {
        boot("USD")
        assertEquals(listOf("stripe"), PayCraft.providersForPlan(plan).map { it.provider })
        boot("INR")
        assertEquals(listOf("stripe", "razorpay"), PayCraft.providersForPlan(plan).map { it.provider })
    }

    @Test fun a_provider_with_no_link_for_the_plan_needs_the_server_and_one_with_a_link_does_not() {
        boot("INR")
        assertTrue(PayCraft.requiresServerCheckout(plan, "razorpay"))
        assertFalse(PayCraft.requiresServerCheckout(plan, "stripe"))
    }

    @Test fun a_binding_naming_the_method_stripe_card_resolves_to_the_stripe_links() {
        // `/config` binds by METHOD (`stripe_card`); links are keyed by PROVIDER (`stripe`). The primary path must
        // open the link, not ask the server (and the buyer for an email) because "stripe_card" has no links.
        boot("USD")
        assertEquals("stripe_card", plan.storeBinding?.provider)
        assertFalse(PayCraft.requiresServerCheckout(plan))
    }

    @Test fun one_eligible_provider_skips_the_sheet_and_checks_out_with_that_provider() {
        boot("USD")
        val v = vm()
        v.onShown()
        v.dispatch(PayCraftPaywallAction.SelectPlan(plan))
        v.dispatch(PayCraftPaywallAction.Subscribe)
        assertNull(v.state.value.providerSheetTarget, "AutoSkipWhenSingle: one provider, no sheet")
        assertEquals(listOf("https://buy.stripe.com/usd"), opened)
        val start = events.first { it.name == PayCraftEventName.CheckoutStart }
        assertEquals("stripe", start.provider)
    }

    @Test fun two_eligible_providers_open_the_sheet_with_only_them() {
        boot("INR")
        val v = vm()
        v.onShown()
        v.dispatch(PayCraftPaywallAction.SelectPlan(plan))
        v.dispatch(PayCraftPaywallAction.Subscribe)
        assertEquals(plan, v.state.value.providerSheetTarget)
        assertEquals(listOf("stripe", "razorpay"), v.state.value.providerSheetProviders.map { it.provider })
        assertTrue(opened.isEmpty(), "nothing opens until the buyer picks")
    }

    // ── the provider path through server checkout ────────────────────────────────────────────────

    private class Seen(val plan: BillingPlan, val email: String?, val provider: String?)

    @Test fun picking_razorpay_mints_the_page_on_the_server_for_that_provider_and_opens_it() {
        boot("INR")
        var seen: Seen? = null
        PayCraft.serverCheckoutOverride = { p, email, provider ->
            seen = Seen(p, email, provider)
            CheckoutInitiateClient.Result.Ok("https://rzp.io/i/abc", "razorpay", "sub_1")
        }
        val v = vm()
        v.onShown()
        v.dispatch(PayCraftPaywallAction.UpdateEmail("buyer@x.test"))
        v.dispatch(PayCraftPaywallAction.CheckoutWithProvider(plan, razorpay))
        assertEquals("razorpay", seen?.provider)
        assertEquals("buyer@x.test", seen?.email)
        assertEquals("pro-monthly", seen?.plan?.sku)
        assertEquals(listOf("https://rzp.io/i/abc"), opened)
        assertNull(v.state.value.errorMessage)
        assertFalse(v.state.value.isSubmitting)
        assertEquals("razorpay", events.first { it.name == PayCraftEventName.CheckoutStart }.provider)
        assertTrue(events.none { it.name == PayCraftEventName.PurchaseFail })
    }

    @Test fun the_servers_refusal_reaches_the_buyer_as_written() {
        boot("INR")
        val reason = "no Razorpay plan for currency USD — this product has plans for INR"
        PayCraft.serverCheckoutOverride = { _, _, _ -> CheckoutInitiateClient.Result.Rejected(reason) }
        val v = vm()
        v.onShown()
        v.dispatch(PayCraftPaywallAction.UpdateEmail("buyer@x.test"))
        v.dispatch(PayCraftPaywallAction.CheckoutWithProvider(plan, razorpay))
        assertEquals(reason, v.state.value.errorMessage)
        assertTrue(opened.isEmpty())
        val fail = events.last { it.name == PayCraftEventName.PurchaseFail }
        assertEquals("checkout_rejected", fail.code)
    }

    @Test fun a_server_error_is_a_generic_message_and_a_failed_attempt() {
        boot("INR")
        PayCraft.serverCheckoutOverride = { _, _, _ -> CheckoutInitiateClient.Result.Error("socket closed") }
        val v = vm()
        v.onShown()
        v.dispatch(PayCraftPaywallAction.UpdateEmail("buyer@x.test"))
        v.dispatch(PayCraftPaywallAction.CheckoutWithProvider(plan, razorpay))
        assertEquals("Couldn't start checkout. Please try again or contact support.", v.state.value.errorMessage)
        assertEquals("checkout_error", events.last { it.name == PayCraftEventName.PurchaseFail }.code)
    }

    @Test fun the_known_account_email_is_used_when_nothing_was_typed_and_a_missing_one_is_asked_for() {
        boot("INR")
        var email: String? = "unset"
        PayCraft.serverCheckoutOverride = { _, e, _ ->
            email = e
            CheckoutInitiateClient.Result.Ok("https://rzp.io/i/known", "razorpay", null)
        }
        val billing = FakeBillingManager()
        val v = vm(billing)
        v.onShown()
        v.dispatch(PayCraftPaywallAction.CheckoutWithProvider(plan, razorpay))
        // A tree without an email field (Reels Downloader's) gets a PROMPT, not a message with nothing to type into.
        assertEquals(CheckoutEmailPrompt(plan, "razorpay"), v.state.value.checkoutEmailPrompt)
        assertFalse(v.state.value.isSubmitting)
        assertEquals("unset", email, "no request without a contact to bind the mandate to")

        // A bad address keeps the prompt open with a validation message; a good one resumes THIS checkout.
        v.dispatch(PayCraftPaywallAction.SubmitCheckoutEmail("not-an-email"))
        assertEquals("Please enter a valid email address", v.state.value.emailError)
        assertEquals("unset", email)
        v.dispatch(PayCraftPaywallAction.SubmitCheckoutEmail("typed@x.test"))
        assertEquals("typed@x.test", email)
        assertNull(v.state.value.checkoutEmailPrompt)
        assertEquals(listOf("https://rzp.io/i/known"), opened)

        // Once the SDK knows the account, nothing is asked.
        email = "unset"
        billing.emitEmail("known@x.test")
        v.dispatch(PayCraftPaywallAction.UpdateEmail(""))
        v.dispatch(PayCraftPaywallAction.CheckoutWithProvider(plan, razorpay))
        assertEquals("known@x.test", email)
        assertNull(v.state.value.checkoutEmailPrompt)
    }

    @Test fun cancelling_the_email_prompt_leaves_the_paywall_idle() {
        boot("INR")
        PayCraft.serverCheckoutOverride = { _, _, _ -> error("never asked") }
        val v = vm()
        v.onShown()
        v.dispatch(PayCraftPaywallAction.CheckoutWithProvider(plan, razorpay))
        v.dispatch(PayCraftPaywallAction.DismissCheckoutEmailPrompt)
        assertNull(v.state.value.checkoutEmailPrompt)
        assertFalse(v.state.value.isSubmitting)
        assertNull(v.state.value.errorMessage)
    }

    @Test fun stripe_from_the_sheet_still_opens_its_link_directly() {
        boot("INR")
        PayCraft.serverCheckoutOverride =
            { _, _, _ -> error("the server must not be asked for a provider with a link") }
        val v = vm()
        v.onShown()
        v.dispatch(PayCraftPaywallAction.CheckoutWithProvider(plan, stripe))
        assertEquals(listOf("https://buy.stripe.com/inr"), opened)
    }

    // ── the sandbox switch (part 4) ───────────────────────────────────────────────────────────────

    private val sandbox = ProviderDto("sandbox") // no links, no prices — a server-minted test checkout

    /** `/config` serves the sandbox provider LAST, and only in test mode. `mode` pins it for the test. */
    private fun bootSandbox(shownCurrency: String, mode: PayCraft.Mode) {
        PayCraft.initialize(
            apiKey = "pk_test_sandbox-path",
            backend = PayCraftBackend.Mock(
                staticConfig = SuiteConfig(
                    tenantId = "t-sandbox-path",
                    products = listOf(product(shownCurrency)),
                    providers = listOf(stripe, sandbox),
                ),
            ),
            options = com.mobilebytelabs.paycraft.InitOptions(modeOverride = mode),
        )
    }

    @Test fun test_mode_offers_the_sandbox_as_a_pay_option_and_live_mode_never_does() {
        bootSandbox("USD", PayCraft.Mode.Test)
        assertEquals(listOf("stripe", "sandbox"), PayCraft.providersForPlan(plan).map { it.provider })
        bootSandbox("USD", PayCraft.Mode.Live)
        assertEquals(listOf("stripe"), PayCraft.providersForPlan(plan).map { it.provider })
    }

    @Test fun the_sandbox_has_no_link_so_it_is_minted_on_the_server() {
        bootSandbox("USD", PayCraft.Mode.Test)
        assertTrue(PayCraft.requiresServerCheckout(plan, "sandbox"))
    }

    @Test fun picking_the_sandbox_mints_the_test_page_on_the_server_and_opens_it() {
        bootSandbox("USD", PayCraft.Mode.Test)
        var seen: Seen? = null
        PayCraft.serverCheckoutOverride = { p, email, provider ->
            seen = Seen(p, email, provider)
            CheckoutInitiateClient.Result.Ok("https://pay.test/sandbox", "sandbox", "sub_sbx")
        }
        val v = vm()
        v.onShown()
        v.dispatch(PayCraftPaywallAction.UpdateEmail("buyer@x.test"))
        v.dispatch(PayCraftPaywallAction.CheckoutWithProvider(plan, sandbox))
        assertEquals("sandbox", seen?.provider)
        assertEquals("pro-monthly", seen?.plan?.sku)
        assertEquals(listOf("https://pay.test/sandbox"), opened)
        assertEquals("sandbox", events.first { it.name == PayCraftEventName.CheckoutStart }.provider)
        assertTrue(events.none { it.name == PayCraftEventName.PurchaseFail })
    }
}
