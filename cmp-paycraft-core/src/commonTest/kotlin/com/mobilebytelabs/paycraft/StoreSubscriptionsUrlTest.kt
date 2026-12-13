package com.mobilebytelabs.paycraft

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull

/**
 * The store-manage destination, per platform.
 *
 * Regression for the defect this fallback exists to fix: `provider.getManageUrl` returns null for
 * every native store, so `manageSubscription` was a NO-OP for a store-billed subscriber — the
 * Manage-subscription button did nothing. The first host to notice filled the gap itself and
 * hardcoded the Google Play URL for ALL platforms, so an iPhone subscriber was sent to a page that
 * cannot show their subscription, from the one screen whose job is cancelling it.
 */
class StoreSubscriptionsUrlTest {

    @Test
    fun androidGoesToPlay() {
        assertEquals(
            "https://play.google.com/store/account/subscriptions",
            storeSubscriptionsUrlFor("android"),
        )
    }

    @Test
    fun iosGoesToApple_notPlay() {
        // The actual bug: this used to be the Play URL.
        assertEquals(
            "https://apps.apple.com/account/subscriptions",
            storeSubscriptionsUrlFor("ios"),
        )
    }

    @Test
    fun macosSharesTheAppleAccountPage() {
        assertEquals(
            "https://apps.apple.com/account/subscriptions",
            storeSubscriptionsUrlFor("macos"),
        )
    }

    @Test
    fun platformStringIsCaseInsensitive() {
        // PlatformInfo.platform is not contractually lower-case; matching exactly would silently
        // fall through to null on a platform that capitalises.
        assertEquals(storeSubscriptionsUrlFor("ios"), storeSubscriptionsUrlFor("iOS"))
        assertEquals(storeSubscriptionsUrlFor("android"), storeSubscriptionsUrlFor("Android"))
    }

    @Test
    fun webBilledSubscriberIsNeverSentToAStore() {
        // Device check 2026-12-10: a Stripe subscriber on Android tapped Manage and landed on Google
        // Play, which knows nothing about a Stripe subscription. Their page is the provider's, or none.
        assertNull(storeSubscriptionsUrlFor("android", provider = "stripe"))
        assertNull(storeSubscriptionsUrlFor("ios", provider = "razorpay"))
    }

    @Test
    fun storeBilledOrUnknownSubscriberKeepsTheStorePage() {
        assertEquals(storeSubscriptionsUrlFor("android"), storeSubscriptionsUrlFor("android", provider = "google_play"))
        assertEquals(storeSubscriptionsUrlFor("ios"), storeSubscriptionsUrlFor("ios", provider = "app_store"))
        assertEquals(storeSubscriptionsUrlFor("android"), storeSubscriptionsUrlFor("android", provider = null))
    }

    @Test
    fun platformsWithNoStorePageReturnNull() {
        // Honest "nowhere to send them" — the caller hides the affordance rather than opening a
        // page that cannot help. Guessing a store here is how the original defect happened.
        assertNull(storeSubscriptionsUrlFor("jvm"))
        assertNull(storeSubscriptionsUrlFor("desktop"))
        assertNull(storeSubscriptionsUrlFor("web"))
        assertNull(storeSubscriptionsUrlFor(""))
    }
}
