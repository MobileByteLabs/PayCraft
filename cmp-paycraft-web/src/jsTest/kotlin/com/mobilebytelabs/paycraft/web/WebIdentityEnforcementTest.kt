package com.mobilebytelabs.paycraft.web

import com.mobilebytelabs.paycraft.PayCraftSdkVersion
import kotlinx.coroutines.await
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.jsonPrimitive
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertNull
import kotlin.test.assertTrue

/** Device identity hardening on the web (paycraft-device-identity-hardening AC-9). */
class WebIdentityEnforcementTest {
    private val backend = "https://example.supabase.co"

    private fun sdk(net: FakeTransport): PayCraftWeb = PayCraftWeb("pk_test_abc", null, backend, "anon-key").also {
        it.transport = net
        it.store = TokenStore(MemoryKeyValue())
        it.newDeviceId = { "dev-web-1" }
        it.deviceName = { "Chrome on Mac" }
    }

    private fun net() = FakeTransport()
        .on("/functions/v1/identity-token/verify") { """{"email":"a@x.com","provider":"google"}""" }
        .on("/rest/v1/rpc/register_device") { """{"server_token":"srv_1","conflict":false}""" }

    /** The version header rides the shared contract map (Phase 3); the web adds no header of its own. */
    @Test fun every_call_reports_the_sdk_version() = runTest {
        val n = net()
        sdk(n).signIn("google", "id-token", null).await()
        assertTrue(n.calls.isNotEmpty())
        assertTrue(
            n.calls.all {
                it.headers["x-paycraft-sdk"] == PayCraftSdkVersion.VALUE
            },
            "${n.calls.map { it.headers }}",
        )
    }

    @Test fun a_refused_unverified_device_gets_its_own_code() = runTest {
        val n = net().on("/rest/v1/rpc/allowance_status", status = 403) { """{"error":"identity_not_verified"}""" }
        val pc = sdk(n).also { it.signIn("google", "id-token", null).await() }
        val e = assertFailsWith<PayCraftWebError> { pc.deviceCall("allowance_status", "full-edit", null).await() }
        assertEquals("identity_not_verified", e.code)
    }

    @Test fun any_other_403_keeps_http_403() = runTest {
        val n = net().on("/rest/v1/rpc/allowance_status", status = 403) { """{"error":"forbidden"}""" }
        val pc = sdk(n).also { it.signIn("google", "id-token", null).await() }
        val e = assertFailsWith<PayCraftWebError> { pc.deviceCall("allowance_status", "full-edit", null).await() }
        assertEquals("http_403", e.code)
    }

    @Test fun change_posts_token_and_plan_as_this_device() = runTest {
        val n = net().on("/functions/v1/subscription-change") { """{"plan":"pro","effective":"now"}""" }
        val pc = sdk(n).also { it.signIn("google", "id-token", null).await() }
        assertEquals("""{"plan":"pro","effective":"now"}""", pc.devicePost("subscription-change", "pro").await())
        val i = n.calls.indexOfLast { it.url.contains("subscription-change") }
        assertTrue(n.calls[i].url.endsWith("/functions/v1/subscription-change?apiKey=pk_test_abc"), n.calls[i].url)
        assertEquals("srv_1", n.body(i)["token"]!!.jsonPrimitive.content)
        assertEquals("pro", n.body(i)["plan"]!!.jsonPrimitive.content)
    }

    @Test fun cancel_sends_no_plan() = runTest {
        val n = net().on("/functions/v1/subscription-cancel") {
            """{"cancelled":true,"ends_at":"2027-01-08T00:00:00Z"}"""
        }
        val pc = sdk(n).also { it.signIn("google", "id-token", null).await() }
        pc.devicePost("subscription-cancel", null).await()
        assertNull(n.body(n.calls.indexOfLast { it.url.contains("subscription-cancel") })["plan"])
    }

    @Test fun unverified_cancel_rejects_identity_not_verified() = runTest {
        val n = net().on("/functions/v1/subscription-cancel", status = 403) { """{"error":"identity_not_verified"}""" }
        val pc = sdk(n).also { it.signIn("google", "id-token", null).await() }
        val e = assertFailsWith<PayCraftWebError> { pc.devicePost("subscription-cancel", null).await() }
        assertEquals("identity_not_verified", e.code)
    }

    @Test fun signed_out_rejects_sign_in_required() = runTest {
        val e = assertFailsWith<PayCraftWebError> { sdk(net()).devicePost("subscription-cancel", null).await() }
        assertEquals("sign_in_required", e.code)
    }

    @Test fun signed_in_checkout_carries_the_device_token() = runTest {
        val n = net().on("/functions/v1/config") { PayCraftWebTest.CONFIG_JSON }
            .on("/functions/v1/checkout-initiate") { """{"url":"https://rzp.io/i/abc"}""" }
        val pc = sdk(n).also {
            it.currentPage = { null }
            it.doSignIn("google", "t", null)
        }
        pc.resolveCheckoutUrl("pro-monthly", "INR")
        assertEquals("srv_1", n.bodyOf("/functions/v1/checkout-initiate")["deviceToken"]!!.jsonPrimitive.content)
    }

    /**
     * No device token stored: email and token are saved together, so a fully signed-out browser stops at
     * `sign_in_required` before checkout-initiate; a store holding only the email is the one path that reaches it.
     */
    @Test fun signed_out_checkout_sends_no_device_token() = runTest {
        val n = net().on("/functions/v1/config") { PayCraftWebTest.CONFIG_JSON }
            .on("/functions/v1/checkout-initiate") { """{"url":"https://rzp.io/i/abc"}""" }
        val kv = MemoryKeyValue().also { it.set(EMAIL_KEY, "a@x.com") }
        val pc = sdk(n).also {
            it.store = TokenStore(kv)
            it.currentPage = { null }
        }
        pc.resolveCheckoutUrl("pro-monthly", "INR")
        assertNull(n.bodyOf("/functions/v1/checkout-initiate")["deviceToken"])
    }
}
