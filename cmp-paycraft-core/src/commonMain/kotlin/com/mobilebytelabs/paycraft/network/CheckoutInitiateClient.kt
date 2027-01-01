package com.mobilebytelabs.paycraft.network

import com.mobilebytelabs.paycraft.PayCraftBackend
import com.mobilebytelabs.paycraft.contract.PayCraftContract
import com.mobilebytelabs.paycraft.platform.DeviceTokenStore
import io.ktor.client.HttpClient
import io.ktor.client.call.body
import io.ktor.client.request.post
import io.ktor.client.request.setBody
import io.ktor.client.statement.bodyAsText
import io.ktor.http.ContentType
import io.ktor.http.HttpStatusCode
import io.ktor.http.contentType
import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive

/**
 * Client for `POST /functions/v1/checkout-initiate` — the per-customer checkout lane.
 *
 * WHY A SERVER ROUND-TRIP INSTEAD OF A URL THE SDK BUILDS ITSELF
 * Some checkouts cannot be addressed by a static link. A Razorpay recurring plan is the case that
 * forced this: an auth link authorises ONE customer's mandate, so it carries their contact, and no
 * reusable product-level link exists. The SDK cannot mint one, and it must never hold the merchant
 * secret that could. So the server does it and hands back a `short_url`.
 *
 * Until this existed the SDK had only the static-link path, fell through it for every subscription
 * bound to a PSP plan, and the paywall's Continue button failed with "no checkout URL for currency
 * INR" while the plan id sat right there in the config.
 */
class CheckoutInitiateClient(private val httpClient: HttpClient, private val backend: PayCraftBackend) {

    @Serializable
    private data class InitiateResponse(
        val url: String,
        val provider: String? = null,
        val currency: String? = null,
        @SerialName("subscription_id") val subscriptionId: String? = null,
    )

    @Serializable
    private data class ErrorBody(val error: String? = null)

    sealed class Result {
        /** [url] is the customer-facing page to open — a mandate authorisation, not a receipt. */
        data class Ok(val url: String, val provider: String?, val subscriptionId: String?) : Result()

        /** The request was understood and refused; [message] is safe to show a buyer-facing surface. */
        data class Rejected(val message: String) : Result()

        data class Error(val message: String) : Result()
    }

    suspend fun initiate(
        apiKey: String,
        sku: String,
        email: String,
        name: String? = null,
        phone: String? = null,
        currency: String? = null,
        attemptId: String? = null,
        provider: String? = null,
    ): Result = initiateWithOffer(
        apiKey,
        sku,
        email,
        name,
        phone,
        currency,
        offerId = null,
        deviceRef = null,
        attemptId = attemptId,
        provider = provider,
    )

    /** The 3.0.x signature, kept for binary compatibility; sends the stored device token like the 3.1 one. */
    @Deprecated("Binary compatibility with SDK 3.0.x", level = DeprecationLevel.HIDDEN)
    suspend fun initiateWithOffer(
        apiKey: String,
        sku: String,
        email: String,
        name: String? = null,
        phone: String? = null,
        currency: String? = null,
        offerId: String?,
        deviceRef: String?,
        attemptId: String? = null,
        provider: String? = null,
    ): Result = initiateWithOffer(
        apiKey,
        sku,
        email,
        name,
        phone,
        currency,
        offerId,
        deviceRef,
        attemptId,
        provider,
        DeviceTokenStore.getToken(),
    )

    /**
     * [initiate] with a claimed win-back [offerId]: the server applies its discount, or answers 409
     * `offer_not_usable` (→ [Result.Rejected] carrying that code) when it is not this buyer's or has ended.
     * [attemptId] is the purchase attempt this checkout belongs to.
     */
    suspend fun initiateWithOffer(
        apiKey: String,
        sku: String,
        email: String,
        name: String? = null,
        phone: String? = null,
        currency: String? = null,
        offerId: String?,
        deviceRef: String?,
        attemptId: String? = null,
        /** The buyer's pick from "Choose how to pay" (`stripe` / `razorpay`); null = the server's bound provider. */
        provider: String? = null,
        /** Proves the buyer for a win-back offer under identity_enforcement=enforce; sent only when present. */
        deviceToken: String? = DeviceTokenStore.getToken(),
    ): Result {
        val url = PayCraftContract.checkoutInitiateUrl(backend.supabaseUrl, apiKey)
        // The one body definition the browser SDK shares; [attemptId] opens the server's attempt record so the PSP's
        // later webhook lands on the same timeline (paycraft-attempt-observability D5). The device token is appended
        // here, not in the shared builder, so the web bundle is untouched (no default args there, D16).
        val base = PayCraftContract.checkoutInitiateBody(
            sku = sku,
            email = email,
            attemptId = attemptId,
            name = name,
            phone = phone,
            currency = currency,
            provider = provider,
            returnUrl = null,
            offerId = offerId,
            deviceRef = deviceRef,
        )
        val body = deviceToken?.let { JsonObject(base + (PayCraftContract.DEVICE_TOKEN_FIELD to JsonPrimitive(it))) }
            ?: base
        return try {
            val response = httpClient.post(url) {
                contentType(ContentType.Application.Json)
                setBody(body)
            }
            when (response.status) {
                HttpStatusCode.OK -> {
                    val body = response.body<InitiateResponse>()
                    if (body.url.isBlank()) {
                        Result.Error("Checkout service returned no URL")
                    } else {
                        Result.Ok(body.url, body.provider, body.subscriptionId)
                    }
                }

                HttpStatusCode.Unauthorized -> Result.Error("Invalid API key")

                HttpStatusCode.TooManyRequests ->
                    Result.Rejected("Too many checkout attempts — try again in a minute")

                // 409 is the server saying the request was understood and cannot be served as asked
                // (no plan for this currency, provider not connected, product is not a subscription).
                // Those messages are written for a human and are worth passing through verbatim.
                HttpStatusCode.Conflict, HttpStatusCode.BadRequest, HttpStatusCode.NotFound -> {
                    Result.Rejected(errorOf(response.bodyAsText()) ?: "Checkout is not available for this plan")
                }

                else -> Result.Error(
                    errorOf(response.bodyAsText()) ?: "Checkout failed (HTTP ${response.status.value})",
                )
            }
        } catch (e: Throwable) {
            Result.Error(e.message ?: "Network error")
        }
    }

    private fun errorOf(text: String): String? = runCatching { errorJson.decodeFromString<ErrorBody>(text) }
        .getOrNull()
        ?.error

    private companion object {
        val errorJson = Json { ignoreUnknownKeys = true }
    }
}
