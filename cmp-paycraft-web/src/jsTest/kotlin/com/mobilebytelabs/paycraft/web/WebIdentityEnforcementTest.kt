package com.mobilebytelabs.paycraft.web

import com.mobilebytelabs.paycraft.PayCraftSdkVersion
import kotlinx.coroutines.await
import kotlinx.coroutines.test.runTest
import kotlin.test.Test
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
        assertTrue(n.calls.all { it.headers["x-paycraft-sdk"] == PayCraftSdkVersion.VALUE }, "${n.calls.map { it.headers }}")
    }
}
