package com.mobilebytelabs.paycraft.core

import com.mobilebytelabs.paycraft.model.BillingState
import com.mobilebytelabs.paycraft.network.BillingIssueDto
import com.mobilebytelabs.paycraft.persistence.EntitlementCache
import com.mobilebytelabs.paycraft.persistence.PayCraftStore
import com.mobilebytelabs.paycraft.testsupport.FakePayCraftService
import com.mobilebytelabs.paycraft.testsupport.InMemoryEntitlementDao
import com.mobilebytelabs.paycraft.testsupport.SpyNativeBillingClient
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.test.runTest
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeout
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertIs
import kotlin.time.Duration.Companion.hours

/**
 * A failed renewal is a [BillingState.BillingIssue], not a bare Free (server migration 233).
 *
 * Live finding 2026-12-02 (Reels Downloader, Stripe): a trial's first charge failed, `past_due` removed access,
 * and the app showed plain Free with no word about why. The server now records the issue; when the premium
 * check says no, the SDK asks `get_billing_issue` and renders the fix instead of silence. Every `isPremium`
 * gate stays off either way.
 */
class BillingIssueStateTest {

    private class EmailStore(private val email: String) : PayCraftStore {
        override suspend fun saveEmail(email: String) = Unit
        override suspend fun getEmail(): String? = email
        override suspend fun clearEmail() = Unit
    }

    private fun manager(service: FakePayCraftService): PayCraftBillingManager {
        val native = SpyNativeBillingClient()
        return PayCraftBillingManager(
            service = service,
            store = EmailStore("buyer@test.local"),
            repo = EntitlementRepository(
                cache = EntitlementCache(service, InMemoryEntitlementDao(), ttl = 24.hours),
                native = native,
                service = service,
                platform = { "android" },
            ),
            nativeBillingClient = native,
            dispatcher = Dispatchers.Default,
        )
    }

    private suspend fun PayCraftBillingManager.settled(): BillingState = withContext(Dispatchers.Default) {
        withTimeout(5_000) { billingState.first { it !is BillingState.Loading } }
    }

    @Test
    fun a_failed_renewal_renders_as_a_billing_issue_with_the_fix_link_and_deadline() = runTest {
        val service = FakePayCraftService().apply {
            serverPremium = false
            billingIssue = BillingIssueDto(
                provider = "stripe",
                plan = "pro-monthly",
                hostedInvoiceUrl = "https://invoice.stripe.com/i/abc",
                resolveBy = "2026-12-05T14:18:00Z",
                failureCount = 1,
            )
        }
        val manager = manager(service)

        val state = assertIs<BillingState.BillingIssue>(manager.settled())
        assertEquals("pro-monthly", state.plan)
        assertEquals("https://invoice.stripe.com/i/abc", state.updateUrl)
        assertEquals("2026-12-05T14:18:00Z", state.resolveBy)
        assertEquals("stripe", state.provider)
        assertFalse(manager.isPremium.value, "a billing issue never unlocks premium")
    }

    @Test
    fun no_open_issue_is_plain_free() = runTest {
        val manager = manager(
            FakePayCraftService().apply {
                serverPremium = false
                billingIssue = null
            },
        )
        assertIs<BillingState.Free>(manager.settled())
        assertFalse(manager.isPremium.value)
    }
}
