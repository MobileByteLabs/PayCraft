package com.mobilebytelabs.paycraft.network

import com.mobilebytelabs.paycraft.PayCraft
import com.mobilebytelabs.paycraft.PayCraftBackend
import com.mobilebytelabs.paycraft.PayCraftSdkVersion
import com.mobilebytelabs.paycraft.contract.PayCraftContract
import com.mobilebytelabs.paycraft.di.payCraftSupabaseClient
import com.mobilebytelabs.paycraft.model.SubscriptionActionResult
import com.mobilebytelabs.paycraft.platform.DeviceTokenStore
import io.ktor.client.HttpClient
import io.ktor.client.engine.mock.MockEngine
import io.ktor.client.engine.mock.respond
import io.ktor.client.plugins.contentnegotiation.ContentNegotiation
import io.ktor.client.request.HttpRequestData
import io.ktor.http.HttpHeaders
import io.ktor.http.HttpStatusCode
import io.ktor.http.content.TextContent
import io.ktor.http.headersOf
import io.ktor.serialization.kotlinx.json.json
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.koin.core.context.startKoin
import org.koin.core.context.stopKoin
import org.koin.dsl.module
import kotlin.test.AfterTest
import kotlin.test.BeforeTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertIs
import kotlin.test.assertTrue

/**
 * SDK 3.1.0 against the identity-enforcement server (paycraft-device-identity-hardening AC-7 client half, AC-8):
 * every request carries `x-paycraft-sdk`, cancel / change go through the `subscription-cancel` /
 * `subscription-change` edge functions with the device token, a 403 `identity_not_verified` becomes a typed
 * [SubscriptionActionResult.IdentityNotVerified] carrying the provider page, and checkout-initiate carries the
 * stored device token so a win-back offer can be honoured under enforce.
 */
class IdentityEnforcementSdkTest {
    private val seen = mutableListOf<HttpRequestData>()

    private fun engine(status: HttpStatusCode, body: String) = MockEngine { req ->
        seen += req
        respond(body, status, headersOf(HttpHeaders.ContentType, "application/json"))
    }

    private fun service(e: MockEngine) =
        PayCraftServiceImpl(payCraftSupabaseClient(PayCraft.backend, e), "pk_test_idh", HttpClient(e))

    private fun HttpRequestData.bodyText(): String = (body as TextContent).text

    @BeforeTest
    fun init() {
        runCatching { stopKoin() }
        PayCraft.initialize("pk_test_idh", PayCraftBackend.SelfHosted("https://pc.test", "anon"))
    }

    @AfterTest
    fun tearDown() {
        runCatching { stopKoin() }
        DeviceTokenStore.clearToken()
    }

    @Test
    fun contract_headers_carry_sdk_version() = assertEquals(
        PayCraftSdkVersion.VALUE,
        PayCraftContract.headers("anon", "android", "test", json = true)["x-paycraft-sdk"],
    )

    @Test
    fun rpc_calls_carry_sdk_version() = runTest {
        service(engine(HttpStatusCode.OK, "true")).isPremium("tok")
        assertEquals(PayCraftSdkVersion.VALUE, seen.single().headers["x-paycraft-sdk"])
    }

    @Test
    fun cancel_posts_token_to_subscription_cancel() = runTest {
        val r = service(engine(HttpStatusCode.OK, """{"cancelled":true,"ends_at":"2026-12-31T00:00:00Z"}"""))
            .cancelSubscription("tok")
        assertEquals("/functions/v1/subscription-cancel", seen.single().url.encodedPath)
        assertEquals("pk_test_idh", seen.single().url.parameters["apiKey"])
        assertEquals(
            "tok",
            Json.parseToJsonElement(seen.single().bodyText()).jsonObject["token"]?.jsonPrimitive?.content,
        )
        assertEquals(PayCraftSdkVersion.VALUE, seen.single().headers["x-paycraft-sdk"])
        assertEquals(SubscriptionActionResult.Done(plan = null, effective = "2026-12-31T00:00:00Z"), r)
    }

    @Test
    fun change_plan_posts_token_and_plan() = runTest {
        val r = service(engine(HttpStatusCode.OK, """{"plan":"pro","effective":"now"}""")).changePlan("tok", "pro")
        val req = seen.single()
        assertEquals("/functions/v1/subscription-change", req.url.encodedPath)
        assertEquals("pk_test_idh", req.url.parameters["apiKey"])
        assertEquals(
            Json.parseToJsonElement("""{"token":"tok","plan":"pro"}"""),
            Json.parseToJsonElement(req.bodyText()),
        )
        assertEquals(SubscriptionActionResult.Done(plan = "pro", effective = "now"), r)
    }

    @Test
    fun forbidden_maps_to_identity_not_verified() = runTest {
        val r = service(
            engine(HttpStatusCode.Forbidden, """{"error":"identity_not_verified"}"""),
        ).changePlan("tok", "pro")
        assertIs<SubscriptionActionResult.IdentityNotVerified>(r)
    }

    @Test
    fun store_billed_501_maps_to_manage_in_store() = runTest {
        val r = service(
            engine(HttpStatusCode.NotImplemented, """{"error":"cancel_in_store"}"""),
        ).cancelSubscription("tok")
        assertIs<SubscriptionActionResult.ManageInStore>(r)
    }

    /**
     * Deliberately KEPT (orchestrator deviation from T4): the paywall's "already subscribed → never charge twice"
     * guard for a buyer who is not signed in. Under enforce the server answers false to anonymous callers.
     */
    @Test
    fun has_active_subscription_still_requested_for_double_charge_guard() = runTest {
        assertTrue(service(engine(HttpStatusCode.OK, "true")).hasActiveSubscription("a@b.com"))
        val req = seen.single()
        assertTrue(req.url.encodedPath.endsWith("/rest/v1/rpc/has_active_subscription"), req.url.encodedPath)
        assertEquals(PayCraftSdkVersion.VALUE, req.headers["x-paycraft-sdk"])
    }

    @Test
    fun facade_fills_manage_url_on_identity_not_verified() = runTest {
        val forbidden = engine(HttpStatusCode.Forbidden, """{"error":"identity_not_verified"}""")
        startKoin { modules(module { single<PayCraftService> { service(forbidden) } }) }
        DeviceTokenStore.saveToken("tok")

        val r = PayCraft.cancelSubscription()

        assertEquals(SubscriptionActionResult.IdentityNotVerified(manageUrl = PayCraft.manageSubscriptionUrl()), r)
        assertTrue(PayCraft.identityNotVerified.value)
        PayCraft.markIdentityVerified()
        assertFalse(PayCraft.identityNotVerified.value)
    }

    private fun checkoutClient() = CheckoutInitiateClient(
        HttpClient(engine(HttpStatusCode.OK, """{"url":"https://pay.test/x"}""")) {
            install(ContentNegotiation) { json() }
        },
        PayCraft.backend,
    )

    @Test
    fun checkout_initiate_sends_device_token_when_stored() = runTest {
        checkoutClient().initiateWithOffer(
            "pk_test_idh",
            "pro",
            "a@b.com",
            offerId = "o1",
            deviceRef = null,
            deviceToken = "tok",
        )
        assertEquals(
            "tok",
            Json.parseToJsonElement(seen.single().bodyText()).jsonObject["deviceToken"]?.jsonPrimitive?.content,
        )
    }

    @Test
    fun checkout_initiate_omits_device_token_when_absent() = runTest {
        checkoutClient().initiateWithOffer(
            "pk_test_idh",
            "pro",
            "a@b.com",
            offerId = "o1",
            deviceRef = null,
            deviceToken = null,
        )
        assertFalse("deviceToken" in Json.parseToJsonElement(seen.single().bodyText()).jsonObject)
    }
}
