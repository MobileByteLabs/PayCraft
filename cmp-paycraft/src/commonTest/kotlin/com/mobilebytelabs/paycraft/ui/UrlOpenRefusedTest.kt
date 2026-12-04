package com.mobilebytelabs.paycraft.ui

import com.mobilebytelabs.paycraft.PayCraft
import com.mobilebytelabs.paycraft.PayCraftPlatform
import com.mobilebytelabs.paycraft.analytics.AttemptTracker
import com.mobilebytelabs.paycraft.analytics.PayCraftEvent
import com.mobilebytelabs.paycraft.analytics.PayCraftEventName
import com.mobilebytelabs.paycraft.analytics.code
import com.mobilebytelabs.paycraft.analytics.errorClass
import com.mobilebytelabs.paycraft.core.FakeBillingManager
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
 * A page the OS refuses to open is an ERROR, never a success. On iOS the deprecated `openURL(_:)` was refused
 * ("Force returning false") for every Stripe checkout, and the SDK reported a launched checkout while the buyer
 * saw the sheet close and nothing else — zero Stripe attempts for a month, nothing in any log the dashboard reads.
 */
class UrlOpenRefusedTest {

    private val events = mutableListOf<PayCraftEvent>()
    private val attempts = AttemptTracker(now = { 7L }, newId = { "att-1" }, platform = { "ios" }) { events += it }

    private fun vm() = PayCraftPaywallViewModel(FakeBillingManager()).also {
        it.funnel =
            PaywallFunnelTracker(emit = { e -> events += e }, now = { 7L }, attempts = attempts, attemptEnded = {})
        it.onShown()
    }

    @BeforeTest fun setUp() = Dispatchers.setMain(UnconfinedTestDispatcher())

    @AfterTest fun tearDown() {
        Dispatchers.resetMain()
        PayCraft.urlOpener = { url, onResult -> PayCraftPlatform.openUrl(url, onResult) }
    }

    @Test fun a_refused_checkout_page_is_a_visible_error_and_a_failed_attempt_under_its_own_class() {
        PayCraft.urlOpener = { _, onResult -> onResult(false) }
        val v = vm()
        PayCraft.openUrlReporting("https://buy.stripe.com/x", sku = "pro-monthly")
        assertEquals(
            "Couldn't open the payment page. Check that a browser is available and try again.",
            v.state.value.errorMessage,
        )
        assertFalse(v.state.value.isSubmitting)
        val fail = events.last()
        assertEquals(PayCraftEventName.PurchaseFail, fail.name)
        assertEquals(URL_OPEN_ERROR_CLASS, fail.errorClass)
        assertEquals("os_refused", fail.code)
    }

    @Test fun an_accepted_open_is_not_an_error() {
        PayCraft.urlOpener = { _, onResult -> onResult(true) }
        val v = vm()
        PayCraft.openUrlReporting("https://buy.stripe.com/x", sku = "pro-monthly")
        assertNull(v.state.value.errorMessage)
        assertTrue(events.none { it.name == PayCraftEventName.PurchaseFail })
    }

    @Test fun a_refused_non_checkout_link_shows_an_error_but_fails_no_purchase() {
        PayCraft.urlOpener = { _, onResult -> onResult(false) }
        val v = vm()
        PayCraft.openUrlReporting("https://billing.stripe.com/p/session/x")
        assertEquals(
            "Couldn't open that link. Check that a browser is available and try again.",
            v.state.value.errorMessage,
        )
        assertTrue(events.none { it.name == PayCraftEventName.PurchaseFail })
    }
}
