package com.mobilebytelabs.paycraft.web

import com.mobilebytelabs.paycraft.PayCraftBackend
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue

/**
 * Behaviour of the website SDK against a fake network and in-memory storage.
 *
 * The contract a website relies on: sign-in goes through the SAME path as the mobile SDK (verified
 * Google/Apple identity → register_device with that email → device token), premium is checked with
 * that token, and `isAdFree()` answers synchronously from the cache so a page can decide before it
 * loads a single ad. Storage failures (private mode, blocked site data) must never throw.
 */
class PayCraftWebTest {
    private val backend = "https://example.supabase.co"

    private fun sdk(net: FakeTransport, kv: KeyValue = MemoryKeyValue(), key: String = "pk_test_abc"): PayCraftWeb =
        PayCraftWeb(key, null, backend, "anon-key").also {
            it.transport = net
            it.store = TokenStore(kv)
            it.now = { 1_000_000.0 }
            it.newDeviceId = { "dev-1" }
            it.deviceName = { "Chrome on Android" }
        }

    @Test
    fun configParsesProductsProvidersAndClientIds() = runTest {
        val net = FakeTransport().on("/functions/v1/config") { CONFIG_JSON }
        val cfg = sdk(net).loadConfig()
        assertEquals(1, cfg.products.size)
        assertEquals("pro-monthly", cfg.products[0].sku)
        assertEquals(19900, cfg.products[0].amountCents)
        assertEquals("INR", cfg.products[0].currency)
        assertEquals("razorpay", cfg.providers[0])
        assertEquals("web-client.apps.googleusercontent.com", cfg.googleClientId)
        val call = net.calls.single()
        assertEquals("GET", call.method)
        assertTrue(call.url.endsWith("/functions/v1/config?apiKey=pk_test_abc"))
        assertEquals("anon-key", call.headers["apikey"])
        assertEquals("Bearer anon-key", call.headers["Authorization"])
        assertEquals("web", call.headers["x-paycraft-platform"])
        assertEquals("test", call.headers["x-paycraft-mode"])
    }

    @Test
    fun signInVerifiesTheIdentityThenRegistersWithTheVerifiedEmail() = runTest {
        val net = FakeTransport()
            .on("/functions/v1/identity-token/verify") { """{"email":"a+b@x.com","provider":"google"}""" }
            .on("/rest/v1/rpc/register_device") { """{"server_token":"srv_1","conflict":false}""" }
        val pc = sdk(net)
        val result = pc.doSignIn("google", "id-token-1", null)
        assertEquals("a+b@x.com", result.email)
        assertFalse(result.conflict)
        val verify = net.body(0)
        assertEquals("pk_test_abc", verify["api_key"]!!.jsonPrimitive.content)
        assertEquals("google", verify["provider"]!!.jsonPrimitive.content)
        assertEquals("id-token-1", verify["id_token"]!!.jsonPrimitive.content)
        val reg = net.body(1)
        assertEquals("a+b@x.com", reg["p_email"]!!.jsonPrimitive.content)
        assertEquals("web", reg["p_platform"]!!.jsonPrimitive.content)
        assertEquals("dev-1", reg["p_device_id"]!!.jsonPrimitive.content)
        assertEquals("test", reg["p_mode"]!!.jsonPrimitive.content)
        assertEquals("pk_test_abc", reg["p_api_key"]!!.jsonPrimitive.content)
        assertEquals("a+b@x.com", pc.email())
    }

    @Test
    fun aRejectedIdentityNeverRegistersADevice() = runTest {
        val net = FakeTransport().on("/functions/v1/identity-token/verify", status = 401) {
            """{"error":"invalid_token"}"""
        }
        val pc = sdk(net)
        assertFailsWith<PayCraftWebError> { pc.doSignIn("google", "bad", null) }
        assertEquals(1, net.calls.size)
        assertNull(pc.email())
    }

    @Test
    fun premiumSendsTheStoredTokenAndKeyAndIsCached() = runTest {
        val net = signedIn().on("/rest/v1/rpc/check_premium_with_device") {
            """{"is_premium":true,"token_valid":true,"email":"a+b@x.com"}"""
        }
        val pc = sdk(net)
        pc.doSignIn("google", "t", null)
        assertFalse(pc.isPremium())
        val state = pc.refreshPremium()
        assertTrue(state.isPremium)
        val body = net.bodyOf("/rest/v1/rpc/check_premium_with_device")
        assertEquals("srv_1", body["p_server_token"]!!.jsonPrimitive.content)
        assertEquals("pk_test_abc", body["p_api_key"]!!.jsonPrimitive.content)
        assertTrue(pc.isPremium())
    }

    @Test
    fun isAdFreeMirrorsPremiumAndIsFalseWithoutACache() = runTest {
        val kv = MemoryKeyValue()
        val net = signedIn().on("/rest/v1/rpc/check_premium_with_device") {
            """{"is_premium":true,"token_valid":true,"email":"a+b@x.com"}"""
        }
        val fresh = sdk(net, kv)
        assertFalse(fresh.isAdFree())
        fresh.doSignIn("google", "t", null)
        fresh.refreshPremium()
        assertTrue(fresh.isAdFree())
        // a new page load reads the same storage synchronously
        assertTrue(sdk(FakeTransport(), kv).isAdFree())
    }

    @Test
    fun anExpiredCacheIsNotTrusted() = runTest {
        val kv = MemoryKeyValue()
        val net = signedIn().on("/rest/v1/rpc/check_premium_with_device") {
            """{"is_premium":true,"token_valid":true,"email":"a+b@x.com"}"""
        }
        val pc = sdk(net, kv)
        pc.doSignIn("google", "t", null)
        pc.refreshPremium()
        val later = sdk(FakeTransport(), kv).also { it.now = { 1_000_000.0 + PREMIUM_CACHE_TTL_MS + 1 } }
        assertFalse(later.isAdFree())
    }

    @Test
    fun noTokenMeansNotPremiumWithoutAnyNetworkCall() = runTest {
        val net = FakeTransport()
        val state = sdk(net).refreshPremium()
        assertFalse(state.isPremium)
        assertEquals(0, net.calls.size)
    }

    @Test
    fun withoutSetCountryTheSdkFindsTheCountryItselfOncePerPage() = runTest {
        // Region pricing by default: a site that never calls setCountry still gets its visitor's prices.
        val net = FakeTransport().on("/api/geo") { """{"country":"in"}""" }.on("/functions/v1/config") { CONFIG_JSON }
        val pc = sdk(net).also { it.geoUrl = "https://paycraft.example/api/geo" }
        pc.loadConfig()
        pc.loadConfig()
        assertEquals(1, net.calls.count { it.url.endsWith("/api/geo") }, "asked once per page")
        assertEquals("en-IN", net.calls.last().headers["Accept-Language"])
        assertTrue(net.calls.last().url.contains("country=IN"), net.calls.last().url)
    }

    @Test
    fun anExplicitCountryWinsAndAGeoFailureNeverBlocksConfig() = runTest {
        val explicit = FakeTransport().on("/api/geo") {
            """{"country":"IN"}"""
        }.on("/functions/v1/config") { CONFIG_JSON }
        sdk(explicit).also {
            it.geoUrl = "https://paycraft.example/api/geo"
            it.setCountry("BR")
        }.loadConfig()
        assertEquals(
            0,
            explicit.calls.count {
                it.url.endsWith("/api/geo")
            },
            "the site's choice is never second-guessed",
        )
        assertEquals("en-BR", explicit.calls.last().headers["Accept-Language"])

        for (geo in listOf<Pair<Int, String>>(
            500 to "boom",
            200 to """{"country":null}""",
            200 to """{"country":"XX"}""",
        )) {
            val net = FakeTransport().on("/api/geo", geo.first) {
                geo.second
            }.on("/functions/v1/config") { CONFIG_JSON }
            val cfg = sdk(net).also { it.geoUrl = "https://paycraft.example/api/geo" }.loadConfig()
            assertEquals(1, cfg.products.size, "config still loads after geo answered $geo")
            assertEquals(null, net.calls.last().headers["Accept-Language"])
        }
    }

    @Test
    fun aSelfHostedBackendHasNoGeoLookup() {
        assertNull(PayCraftWeb("pk_test_abc", null, backend, "anon-key").geoUrl)
        assertEquals(CLOUD_GEO_URL, PayCraftWeb("pk_test_abc").geoUrl)
    }

    @Test
    fun theVisitorsCountryPricesConfigLikeTheAppDoes() = runTest {
        // A browser's Accept-Language is a LANGUAGE (most browsers in India say en-US), not where the
        // visitor is. The site knows the real country (its edge's IP geo) and hands it over; /config then
        // prices for that country exactly as it does for the app, which sends `en-<country>`.
        val net = FakeTransport().on("/functions/v1/config") { CONFIG_JSON }
        val pc = sdk(net)
        pc.loadConfig()
        assertEquals(null, net.calls.last().headers["Accept-Language"]) // nothing set → the browser's own

        pc.setCountry("in")
        pc.loadConfig()
        assertEquals("en-IN", net.calls.last().headers["Accept-Language"])
        // ...and in the URL: /config is cacheable and does not vary on Accept-Language, so a browser that
        // fetched it earlier in another language would otherwise answer from its cache with that country's
        // prices (seen live: a visitor in India shown £ from a cached en-GB response).
        assertTrue(net.calls.last().url.contains("country=IN"), net.calls.last().url)

        // Not a country → ignored (never sends a made-up region); null clears it.
        pc.setCountry("India")
        pc.loadConfig()
        assertEquals("en-IN", net.calls.last().headers["Accept-Language"])
        pc.setCountry("XX")
        pc.loadConfig()
        assertEquals("en-IN", net.calls.last().headers["Accept-Language"])
        pc.setCountry(null)
        pc.loadConfig()
        assertEquals(null, net.calls.last().headers["Accept-Language"])
        assertTrue("country=" !in net.calls.last().url)
    }

    @Test
    fun theServersPaymentOptionsAreOfferedAsSentAndUpiChecksOutThroughTheServer() = runTest {
        val cfg = """
            {"tenant_id":"t1","mode":"ad_supported",
             "products":[{"id":"p1","sku":"pro-monthly","type":"subscription","display_name":"Pro Monthly",
               "base_price_cents":999,"base_currency":"USD",
               "resolved_price":{"amount_cents":29900,"currency":"INR","source":"manual"},
               "store_binding":{"provider":"razorpay","product_id":"plan_inr"},
               "stripe_price_id_by_currency":{"USD":"price_usd"},"live_stripe_ids_verified":true,
               "stripe_price_id_by_currency_test":{"USD":"price_t_usd"},
               "razorpay_plan_id_by_currency":{"INR":"plan_inr"},"razorpay_plan_id_by_currency_test":{"INR":"plan_t_inr"},
               "payment_options":[
                 {"id":"upi","via":"razorpay","name":"UPI","methods":[{"id":"upi","label":"UPI"}],"card_brands":[],
                  "note":"Works with any UPI app.","summary":"UPI","checkout":"server","url":null},
                 {"id":"razorpay","via":"razorpay","name":"Razorpay",
                  "methods":[{"id":"card","label":"Cards"},{"id":"netbanking","label":"Netbanking"}],
                  "card_brands":["Visa","RuPay"],"note":null,"summary":"Cards & netbanking","checkout":"server","url":null},
                 {"id":"paypal","via":"paypal","name":"PayPal","methods":[{"id":"paypal","label":"PayPal"}],
                  "card_brands":[],"note":null,"summary":"PayPal","checkout":"link","url":"https://paypal.example/l"}]}],
             "providers":[{"provider":"stripe"},{"provider":"razorpay"}]}
        """.trimIndent()
        val net = signedIn()
            .on("/functions/v1/config") { cfg }
            .on("/functions/v1/checkout-initiate") {
                """{"url":"https://pay.example/pay/razorpay/sub_1","provider":"razorpay"}"""
            }
        val pc = sdk(net)
        pc.doSignIn("google", "t", null)
        pc.loadConfig()
        val options = pc.paymentOptions("pro-monthly", null)
        assertEquals(listOf("upi", "razorpay", "paypal"), options.map { it.provider })
        assertEquals("Cards & netbanking", options[1].methods)
        assertEquals(listOf("Cards", "Netbanking"), options[1].methodList.toList())
        assertEquals(listOf("Visa", "RuPay"), options[1].cardBrands.toList())
        assertEquals("Works with any UPI app.", options[0].note)
        // Another currency than the one the server priced: the local rules answer (Stripe holds the USD price).
        assertEquals(listOf("stripe"), pc.paymentOptions("pro-monthly", "USD").map { it.provider })

        assertEquals("https://pay.example/pay/razorpay/sub_1", pc.resolveCheckoutUrl("pro-monthly", null, "upi"))
        val body = net.bodyOf("/functions/v1/checkout-initiate")
        assertEquals("upi", body["provider"]!!.jsonPrimitive.content)
        assertEquals("INR", body["currency"]!!.jsonPrimitive.content)
        // A provider paid through its own link opens that link.
        assertEquals("https://paypal.example/l", pc.resolveCheckoutUrl("pro-monthly", null, "paypal"))
    }

    @Test
    fun theWebOffersEveryProviderThatCanChargeTheShownCurrencyAndChecksOutWithTheOneChosen() = runTest {
        // INR: Razorpay holds a plan and Stripe a price → both are offered (the web has no store rules),
        // the provider /config bound first; the buyer's pick decides the checkout.
        val cfg = """
            {"tenant_id":"t1","mode":"ad_supported",
             "products":[{"id":"p1","sku":"pro-monthly","type":"subscription","display_name":"Pro Monthly",
               "base_price_cents":999,"base_currency":"USD",
               "resolved_price":{"amount_cents":29900,"currency":"INR","source":"manual"},
               "store_binding":{"provider":"razorpay","product_id":"plan_inr"},
               "stripe_price_id_by_currency":{"USD":"price_usd","INR":"price_inr"},"live_stripe_ids_verified":true,
               "stripe_price_id_by_currency_test":{"USD":"price_t_usd","INR":"price_t_inr"},
               "razorpay_plan_id_by_currency":{"INR":"plan_inr"},"razorpay_plan_id_by_currency_test":{"INR":"plan_t_inr"}}],
             "providers":[{"provider":"stripe"},{"provider":"razorpay"}]}
        """.trimIndent()
        val net = signedIn()
            .on("/functions/v1/config") { cfg }
            .on("/functions/v1/checkout-initiate") {
                """{"url":"https://checkout.stripe.com/c/pay/cs_9","provider":"stripe"}"""
            }
        val pc = sdk(net)
        pc.doSignIn("google", "t", null)
        pc.loadConfig()
        val options = pc.paymentOptions("pro-monthly", null)
        assertEquals(listOf("razorpay", "stripe"), options.map { it.provider })
        assertEquals("UPI, cards, netbanking & wallets", options[0].methods)
        assertEquals("Cards, Apple Pay & Google Pay", options[1].methods)
        // USD: only Stripe holds a USD price
        assertEquals(listOf("stripe"), pc.paymentOptions("pro-monthly", "USD").map { it.provider })

        assertEquals("https://checkout.stripe.com/c/pay/cs_9", pc.resolveCheckoutUrl("pro-monthly", null, "stripe"))
        val body = net.bodyOf("/functions/v1/checkout-initiate")
        assertEquals("stripe", body["provider"]!!.jsonPrimitive.content)
        assertEquals("INR", body["currency"]!!.jsonPrimitive.content)
    }

    @Test
    fun razorpayCheckoutPostsTheSignedInEmail() = runTest {
        val net = signedIn()
            .on("/functions/v1/config") { CONFIG_JSON }
            .on("/functions/v1/checkout-initiate") { """{"url":"https://rzp.io/i/abc","provider":"razorpay"}""" }
        val pc = sdk(net)
        pc.doSignIn("google", "t", null)
        assertEquals("https://rzp.io/i/abc", pc.resolveCheckoutUrl("pro-monthly", "INR"))
        val call = net.calls.last()
        assertTrue(call.url.endsWith("/functions/v1/checkout-initiate?apiKey=pk_test_abc"))
        val body = Json.parseToJsonElement(call.body!!).jsonObject
        assertEquals("pro-monthly", body["sku"]!!.jsonPrimitive.content)
        assertEquals("INR", body["currency"]!!.jsonPrimitive.content)
        assertEquals("a+b@x.com", body["customer"]!!.jsonObject["email"]!!.jsonPrimitive.content)
        assertEquals("razorpay", body["provider"]!!.jsonPrimitive.content)
    }

    @Test
    fun theProviderConfigBoundForTheBuyersCurrencyOpensAServerCheckout() = runTest {
        // /config priced this buyer in USD and bound the product to Stripe (stripe_card = Stripe, card
        // method) because Stripe holds the USD price; with no payment link checkout-initiate opens a
        // Stripe Checkout Session — the provider is sent so the server knows which PSP to call.
        val usd = """
            {"tenant_id":"t1","mode":"ad_supported",
             "products":[{"id":"p1","sku":"pro-monthly","type":"subscription","display_name":"Pro Monthly",
               "interval":"month","base_price_cents":999,"base_currency":"USD",
               "resolved_price":{"amount_cents":999,"currency":"USD","source":"stripe"},
               "store_binding":{"provider":"stripe_card","product_id":"price_usd"}}],
             "providers":[{"provider":"razorpay"},{"provider":"stripe"}]}
        """.trimIndent()
        val net = signedIn()
            .on("/functions/v1/config") { usd }
            .on("/functions/v1/checkout-initiate") {
                """{"url":"https://checkout.stripe.com/c/pay/cs_1","provider":"stripe"}"""
            }
        val pc = sdk(net)
        pc.currentPage = { "https://site.test/pricing/" }
        pc.doSignIn("google", "t", null)
        assertEquals("https://checkout.stripe.com/c/pay/cs_1", pc.resolveCheckoutUrl("pro-monthly", null))
        val body = net.bodyOf("/functions/v1/checkout-initiate")
        assertEquals("stripe", body["provider"]!!.jsonPrimitive.content)
        assertEquals("USD", body["currency"]!!.jsonPrimitive.content)
        // Stripe sends the buyer back to the page they bought from
        assertEquals("https://site.test/pricing/", body["return_url"]!!.jsonPrimitive.content)
    }

    @Test
    fun stripeCheckoutUsesThePaymentLinkWithAnEncodedEmail() = runTest {
        val net = signedIn().on("/functions/v1/config") { STRIPE_CONFIG_JSON }
        val pc = sdk(net)
        pc.currentPage = { null } // no page to return to (a browser page gets a Checkout Session — see below)
        pc.doSignIn("google", "t", null)
        assertEquals(
            "https://buy.stripe.com/test_1?prefilled_email=a%2Bb%40x.com",
            pc.resolveCheckoutUrl("pro-monthly", "USD"),
        )
    }

    @Test
    fun inABrowserStripeOpensACheckoutSessionThatReturnsTheBuyerEvenWhenAPaymentLinkExists() = runTest {
        // 2026-11-17 live ReelExport purchase: a Payment Link ends on Stripe's "Thanks for subscribing" page with no
        // way back (links are created without a redirect). A page that can be returned to gets a Checkout Session,
        // whose success_url brings the buyer back; only a caller with no page (no return_url) keeps the link.
        val net = signedIn()
            .on("/functions/v1/config") { STRIPE_CONFIG_JSON }
            .on("/functions/v1/checkout-initiate") {
                """{"url":"https://checkout.stripe.com/c/pay/cs_back","provider":"stripe"}"""
            }
        val pc = sdk(net)
        pc.currentPage = { "https://site.test/checkout/?plan=pro-monthly" }
        pc.doSignIn("google", "t", null)
        assertEquals("https://checkout.stripe.com/c/pay/cs_back", pc.resolveCheckoutUrl("pro-monthly", "USD"))
        val body = net.bodyOf("/functions/v1/checkout-initiate")
        assertEquals("stripe", body["provider"]!!.jsonPrimitive.content)
        assertEquals("https://site.test/checkout/?plan=pro-monthly", body["return_url"]!!.jsonPrimitive.content)
    }

    @Test
    fun aRazorpayProductWithAPaymentLinkUsesTheLinkNotServerCheckout() = runTest {
        // checkout-initiate only creates SUBSCRIPTIONS (409 for one-time / lifetime) — a product that
        // has a payment link must go to that link, exactly as the app's requiresServerCheckout decides.
        val net = signedIn().on("/functions/v1/config") { RAZORPAY_LINK_CONFIG_JSON }
        val pc = sdk(net)
        pc.doSignIn("google", "t", null)
        assertEquals("https://rzp.io/l/lifetime-inr", pc.resolveCheckoutUrl("lifetime", null))
        assertTrue(net.calls.none { it.url.contains("checkout-initiate") })
    }

    @Test
    fun withoutACurrencyCheckoutUsesThePriceTheBuyerSaw() = runTest {
        val net = signedIn()
            .on("/functions/v1/config") { CONFIG_JSON }
            .on("/functions/v1/checkout-initiate") { """{"url":"https://rzp.io/i/abc"}""" }
        val pc = sdk(net)
        pc.doSignIn("google", "t", null)
        pc.resolveCheckoutUrl("pro-monthly", null)
        assertEquals("INR", net.bodyOf("/functions/v1/checkout-initiate")["currency"]!!.jsonPrimitive.content)
    }

    @Test
    fun stripeFallsBackToUsdThenTheFirstLinkWhenTheShownCurrencyHasNone() = runTest {
        val net = signedIn().on("/functions/v1/config") { STRIPE_MULTI_CURRENCY_CONFIG_JSON }
        val pc = sdk(net)
        pc.currentPage = { null } // the link's currency fallback is what's under test
        pc.doSignIn("google", "t", null)
        // shown price is EUR, which has no link → USD
        assertTrue(pc.resolveCheckoutUrl("pro-monthly", null).startsWith("https://buy.stripe.com/test_usd?"))
    }

    @Test
    fun anExplicitModeWinsOverTheKeyPrefix() = runTest {
        // Since migration 148 new tenants get one modeless key (pk_<hex>) — the site must be able to say "test".
        val net = FakeTransport().on("/functions/v1/config") { CONFIG_JSON }
        val pc = PayCraftWeb("pk_0123abcd", "test", backend, "anon-key").also { it.transport = net }
        pc.loadConfig()
        assertEquals("test", net.calls.single().headers["x-paycraft-mode"])
        val live = FakeTransport().on("/functions/v1/config") { CONFIG_JSON }
        PayCraftWeb("pk_0123abcd", null, backend, "anon-key").also { it.transport = live }.loadConfig()
        assertEquals("live", live.calls.single().headers["x-paycraft-mode"])
    }

    @Test
    fun onlyTheKeyIsNeededForPayCraftCloud() = runTest {
        // Same as the app SDK: PayCraft.initialize(apiKey) targets PayCraft Cloud by default, so a site
        // never copies PayCraft's backend URL or anon key into its own config.
        val net = FakeTransport().on("/functions/v1/config") { CONFIG_JSON }
        PayCraftWeb("pk_live_abc").also { it.transport = net }.loadConfig()
        // ...and region pricing by default: Cloud asks its own geo endpoint once, before /config.
        assertEquals(CLOUD_GEO_URL, net.calls.first().url)
        val call = net.calls.single { it.url.contains("/functions/v1/config") }
        assertTrue(call.url.startsWith("$CLOUD_SUPABASE_URL/functions/v1/config?apiKey=pk_live_abc"))
        assertEquals(CLOUD_SUPABASE_ANON_KEY, call.headers["apikey"])
        assertEquals("live", call.headers["x-paycraft-mode"])
    }

    @Test
    fun subscriptionReturnsPlanRenewalAndCancellation() = runTest {
        val net = signedIn().on("/rest/v1/rpc/get_subscription") {
            """[{"email":"a+b@x.com","provider":"razorpay","plan":"pro-annual","status":"active",
                "current_period_end":"2027-11-07T10:00:00Z","cancel_at_period_end":false,"trial_end":null}]"""
        }
        val pc = sdk(net)
        pc.doSignIn("google", "t", null)
        val sub = pc.loadSubscription()!!
        assertEquals("pro-annual", sub.plan)
        assertEquals("active", sub.status)
        assertEquals("razorpay", sub.provider)
        assertEquals("2027-11-07T10:00:00Z", sub.renewsAt)
        assertFalse(sub.cancelAtPeriodEnd)
        val body = net.bodyOf("/rest/v1/rpc/get_subscription")
        assertEquals("srv_1", body["p_server_token"]!!.jsonPrimitive.content)
        assertEquals("pk_test_abc", body["p_api_key"]!!.jsonPrimitive.content)
    }

    @Test
    fun noSubscriptionOrNoTokenIsNull() = runTest {
        assertNull(sdk(FakeTransport()).loadSubscription())
        val net = signedIn().on("/rest/v1/rpc/get_subscription") { "[]" }
        val pc = sdk(net)
        pc.doSignIn("google", "t", null)
        assertNull(pc.loadSubscription())
    }

    @Test
    fun errorsCarryAStableCode() = runTest {
        val net = FakeTransport().on("/functions/v1/identity-token/verify", status = 401) {
            """{"error":"invalid_token"}"""
        }
        val e = assertFailsWith<PayCraftWebError> { sdk(net).doSignIn("google", "bad", null) }
        assertEquals("http_401", e.code)
        assertEquals("invalid_token", e.message)
    }

    @Test
    fun checkoutRequiresSignIn() = runTest {
        val net = FakeTransport().on("/functions/v1/config") { CONFIG_JSON }
        assertFailsWith<PayCraftWebError> { sdk(net).resolveCheckoutUrl("pro-monthly", null) }
    }

    @Test
    fun aConflictIsReportedAndUseThisDeviceTransfersIt() = runTest {
        val net = FakeTransport()
            .on("/functions/v1/identity-token/verify") { """{"email":"a@x.com","provider":"apple"}""" }
            .on("/rest/v1/rpc/register_device") {
                """{"server_token":"srv_2","conflict":true,"conflicting_device_name":"Pixel 7"}"""
            }
            .on("/rest/v1/rpc/transfer_to_device") { """{"transferred":true}""" }
            .on("/rest/v1/rpc/check_premium_with_device") { """{"is_premium":true,"token_valid":true}""" }
        val pc = sdk(net)
        val r = pc.doSignIn("apple", "t", "nonce-1")
        assertTrue(r.conflict)
        assertEquals("Pixel 7", r.conflictingDeviceName)
        assertEquals("nonce-1", net.body(0)["nonce"]!!.jsonPrimitive.content)
        assertTrue(pc.doUseThisDevice(null))
        val t = net.bodyOf("/rest/v1/rpc/transfer_to_device")
        assertEquals("srv_2", t["p_server_token"]!!.jsonPrimitive.content)
        assertEquals("srv_2", t["p_new_device_token"]!!.jsonPrimitive.content)
        assertTrue("p_replace_device" !in t) // an older server has no such parameter
        assertTrue(pc.isPremium())
    }

    @Test
    fun yourDevicesListsTheSeatsAndSigningOutThisBrowserSignsItOut() = runTest {
        val rows = """[{"device_ref":"me","this_device":true,"device_name":"Chrome on Mac","platform":"web","max_devices":2},
                      {"device_ref":"r1","this_device":false,"device_name":"Pixel 7","platform":"android","max_devices":2}]"""
        val net = signedIn()
            .on("/rest/v1/rpc/get_active_devices") { rows }
            .on("/rest/v1/rpc/sign_out_device") { """{"signed_out":true}""" }
        val pc = sdk(net)
        pc.doSignIn("google", "t", null)
        val list = pc.loadDevices()
        assertEquals(listOf("me", "r1"), list.map { it.ref })
        assertTrue(list[0].thisDevice)
        assertEquals(2, list[0].maxDevices)

        assertTrue(pc.doSignOutDevice("r1"))
        assertEquals("r1", net.bodyOf("/rest/v1/rpc/sign_out_device")["p_device_ref"]!!.jsonPrimitive.content)
        assertEquals("a+b@x.com", pc.email()) // another device: this browser stays signed in

        assertTrue(pc.doSignOutDevice("me"))
        assertEquals(null, pc.email()) // this browser: signed out here too
    }

    @Test
    fun atTheDeviceLimitTheSeatsAreListedAndTheChosenOneIsSignedOut() = runTest {
        val net = FakeTransport()
            .on("/functions/v1/identity-token/verify") { """{"email":"a@x.com","provider":"google"}""" }
            .on("/rest/v1/rpc/register_device") {
                """{"server_token":"srv_3","conflict":true,"conflicting_device_name":"Pixel 7","max_devices":2,
                   "active_devices":[{"device_ref":"r1","device_name":"Pixel 7","platform":"android"},
                                     {"device_ref":"r2","device_name":"iPhone 15","platform":"ios"}]}"""
            }
            .on("/rest/v1/rpc/transfer_to_device") { """{"transferred":true}""" }
            .on("/rest/v1/rpc/check_premium_with_device") { """{"is_premium":true,"token_valid":true}""" }
        val pc = sdk(net)
        assertTrue(pc.doSignIn("google", "t", null).conflict)
        assertEquals(2, pc.maxDevices())
        assertEquals(listOf("Pixel 7", "iPhone 15"), pc.activeDevices().map { it.name })
        assertEquals("ios", pc.activeDevices()[1].platform)
        assertTrue(pc.doUseThisDevice("r2"))
        assertEquals("r2", net.bodyOf("/rest/v1/rpc/transfer_to_device")["p_replace_device"]!!.jsonPrimitive.content)
        assertEquals(0, pc.activeDevices().size) // resolved
        assertTrue(pc.isPremium())
    }

    @Test
    fun signOutClearsTheTokenEmailAndCache() = runTest {
        val kv = MemoryKeyValue()
        val net = signedIn().on("/rest/v1/rpc/check_premium_with_device") {
            """{"is_premium":true,"token_valid":true}"""
        }
        val pc = sdk(net, kv)
        pc.doSignIn("google", "t", null)
        pc.refreshPremium()
        pc.signOut()
        assertFalse(pc.isAdFree())
        assertNull(pc.email())
        assertTrue(kv.isEmptyExceptDeviceId())
    }

    @Test
    fun storageThatThrowsNeverBreaksThePage() = runTest {
        val net = signedIn().on("/rest/v1/rpc/check_premium_with_device") {
            """{"is_premium":true,"token_valid":true}"""
        }
        val pc = sdk(net, ThrowingKeyValue())
        assertFalse(pc.isAdFree())
        pc.doSignIn("google", "t", null)
        pc.refreshPremium()
        pc.signOut()
        assertNull(pc.email())
    }

    private fun signedIn() = FakeTransport()
        .on("/functions/v1/identity-token/verify") { """{"email":"a+b@x.com","provider":"google"}""" }
        .on("/rest/v1/rpc/register_device") { """{"server_token":"srv_1","conflict":false}""" }

    internal companion object {
        val CONFIG_JSON = """
            {"tenant_id":"t1","products":[{"id":"p1","sku":"pro-monthly","type":"subscription",
              "display_name":"Pro","interval":"month","base_price_cents":19900,"base_currency":"INR",
              "trial_duration_days":7,"resolved_price":{"amount_cents":19900,"currency":"INR","source":"global"},
              "store_binding":{"provider":"razorpay","product_id":"plan_inr"}}],
             "providers":[{"provider":"razorpay","test_payment_links":{"pro-monthly":{}}}],
             "mode":"ad_supported",
             "auth":{"google_web_client_id":"web-client.apps.googleusercontent.com","apple_services_id":"com.x.signin"}}
        """.trimIndent()
        val RAZORPAY_LINK_CONFIG_JSON = """
            {"products":[{"id":"p2","sku":"lifetime","type":"lifetime","display_name":"Lifetime",
              "base_price_cents":99900,"base_currency":"INR",
              "store_binding":{"provider":"razorpay","product_id":"plink_1"}}],
             "providers":[{"provider":"razorpay","test_payment_links":{"lifetime":{"INR":"https://rzp.io/l/lifetime-inr"}}}]}
        """.trimIndent()
        val STRIPE_MULTI_CURRENCY_CONFIG_JSON = """
            {"products":[{"id":"p1","sku":"pro-monthly","type":"subscription","display_name":"Pro",
              "base_price_cents":500,"base_currency":"EUR","resolved_price":{"amount_cents":500,"currency":"EUR"}}],
             "providers":[{"provider":"stripe","test_payment_links":{"pro-monthly":{
               "GBP":"https://buy.stripe.com/test_gbp","USD":"https://buy.stripe.com/test_usd"}}}]}
        """.trimIndent()
        val STRIPE_CONFIG_JSON = """
            {"products":[{"id":"p1","sku":"pro-monthly","type":"subscription","display_name":"Pro",
              "interval":"month","base_price_cents":500,"base_currency":"USD"}],
             "providers":[{"provider":"stripe","test_payment_links":{"pro-monthly":{"USD":"https://buy.stripe.com/test_1"}},
                           "live_payment_links":{"pro-monthly":{"USD":"https://buy.stripe.com/live_1"}}}]}
        """.trimIndent()
    }
}

// The Cloud defaults now live in cmp-paycraft-core (PayCraftBackend.Cloud), shared with the app SDK.
private val CLOUD_SUPABASE_URL = PayCraftBackend.Cloud.supabaseUrl
private val CLOUD_SUPABASE_ANON_KEY = PayCraftBackend.Cloud.supabaseAnonKey

internal class FakeTransport : Transport {
    class Call(val method: String, val url: String, val headers: Map<String, String>, val body: String?)

    private val routes = mutableListOf<Triple<String, Int, () -> String>>()
    val calls = mutableListOf<Call>()

    fun on(path: String, status: Int = 200, body: () -> String): FakeTransport = apply {
        routes +=
            Triple(path, status, body)
    }

    /** Answers [path] with each (status, body) in turn, then repeats the last. */
    fun onSequence(path: String, vararg answers: Pair<Int, String>): FakeTransport = apply {
        var i = 0
        sequences[path] = { answers[minOf(i++, answers.size - 1)] }
    }

    private val sequences = mutableMapOf<String, () -> Pair<Int, String>>()

    override suspend fun send(method: String, url: String, headers: Map<String, String>, body: String?): HttpResult {
        calls += Call(method, url, headers, body)
        sequences.entries.lastOrNull { url.substringBefore('?').endsWith(it.key) }?.let { (_, next) ->
            val (status, b) = next()
            return HttpResult(status, b)
        }
        val route = routes.lastOrNull { url.substringBefore('?').endsWith(it.first) }
            ?: return HttpResult(404, """{"error":"no fake route for $url"}""")
        return HttpResult(route.second, route.third())
    }

    fun body(index: Int): JsonObject = Json.parseToJsonElement(calls[index].body!!).jsonObject

    fun bodyOf(path: String): JsonObject =
        Json.parseToJsonElement(calls.last { it.url.substringBefore('?').endsWith(path) }.body!!).jsonObject
}

internal class MemoryKeyValue : KeyValue {
    private val map = mutableMapOf<String, String>()
    override fun get(key: String): String? = map[key]
    override fun set(key: String, value: String) {
        map[key] = value
    }
    override fun remove(key: String) {
        map.remove(key)
    }
    fun isEmptyExceptDeviceId(): Boolean = map.keys.all { it == DEVICE_ID_KEY }
}

internal class ThrowingKeyValue : KeyValue {
    override fun get(key: String): String? = error("SecurityError: storage blocked")
    override fun set(key: String, value: String) = error("QuotaExceededError")
    override fun remove(key: String) = error("SecurityError: storage blocked")
}
