package com.mobilebytelabs.paycraft.contract

import com.mobilebytelabs.paycraft.config.ProductDto
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlin.test.Test
import kotlin.test.assertEquals

/**
 * The app SDKs read a product's chargeable currencies from the decoded [ProductDto]; the web SDK reads the raw
 * `/config` row. Both views of the same row must answer the same, or the mobile "Choose how to pay" sheet and
 * the web one would offer different providers for the same buyer.
 */
class ChargeableCurrenciesDtoTest {

    private val row = """
        {
          "id": "p1", "sku": "pro-weekly", "type": "subscription", "display_name": "Pro Weekly",
          "interval": "week", "base_price_cents": 199, "base_currency": "USD",
          "stripe_price_id_by_currency": {"USD": "price_u", "INR": "price_i", "EUR": ""},
          "stripe_price_id_by_currency_test": {"USD": "price_ut"},
          "razorpay_plan_id_by_currency": {"INR": "plan_live"},
          "razorpay_plan_id_by_currency_test": {"INR": "plan_test", "USD": null},
          "live_stripe_ids_verified": true
        }
    """.trimIndent()

    private val json = Json {
        ignoreUnknownKeys = true
        coerceInputValues = true
    }

    @Test fun the_dto_and_the_raw_row_agree_in_both_modes() {
        val dto = json.decodeFromString<ProductDto>(row)
        val raw = json.parseToJsonElement(row) as JsonObject
        for (test in listOf(false, true)) {
            assertEquals(
                PayCraftContract.chargeableCurrencies(raw, test),
                PayCraftContract.chargeableCurrencies(dto, test),
                "mode test=$test",
            )
        }
        assertEquals(
            mapOf("stripe" to setOf("USD", "INR"), "razorpay" to setOf("INR")),
            PayCraftContract.chargeableCurrencies(dto, test = false),
        )
        assertEquals(
            mapOf("stripe" to setOf("USD"), "razorpay" to setOf("INR")),
            PayCraftContract.chargeableCurrencies(dto, test = true),
        )
    }

    @Test fun unverified_live_stripe_ids_do_not_count_in_live_mode() {
        val dto = json.decodeFromString<ProductDto>(
            row.replace("\"live_stripe_ids_verified\": true", "\"live_stripe_ids_verified\": false"),
        )
        assertEquals(mapOf("razorpay" to setOf("INR")), PayCraftContract.chargeableCurrencies(dto, test = false))
        assertEquals(
            mapOf("stripe" to setOf("USD"), "razorpay" to setOf("INR")),
            PayCraftContract.chargeableCurrencies(dto, test = true),
        )
    }
}
