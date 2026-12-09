package com.mobilebytelabs.paycraft.web.ui

import kotlin.js.Promise
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.fail

/**
 * In-app cancel / change plan: right edge function, right arguments, answer read,
 * a refusal passed through unchanged.
 */
class SubscriptionManageTest {
    private val calls = mutableListOf<List<String?>>()

    private fun pc(answer: Promise<String>): PayCraftWebApi {
        val o: dynamic = js("({})")
        o.devicePost = { fn: String, plan: String? ->
            calls += listOf(fn, plan)
            answer
        }
        return o.unsafeCast<PayCraftWebApi>()
    }

    @Test fun cancel_returns_when_the_plan_ends(): Promise<*> =
        cancelSubscription(pc(Promise.resolve("""{"cancelled":true,"ends_at":"2027-01-08T00:00:00Z"}"""))).then {
            assertEquals("2027-01-08T00:00:00Z", it)
            assertEquals(listOf("subscription-cancel", null), calls.single())
        }

    @Test fun change_sends_the_sku_and_returns_when_it_takes_effect(): Promise<*> =
        changePlan(pc(Promise.resolve("""{"plan":"pro","effective":"now"}""")), "pro").then {
            assertEquals("now", it)
            assertEquals(listOf("subscription-change", "pro"), calls.single())
        }

    @Test fun a_refusal_reaches_the_page_unchanged(): Promise<*> {
        val refused: dynamic = js("({ code: 'identity_not_verified', message: 'identity_not_verified' })")
        return cancelSubscription(pc(Promise.reject(refused.unsafeCast<Throwable>()))).then(
            { fail("expected a rejection") },
            { e -> assertEquals("identity_not_verified", e.asDynamic().code as String) },
        )
    }
}
