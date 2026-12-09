package com.mobilebytelabs.paycraft.network

import io.ktor.client.HttpClient
import kotlin.test.Test
import kotlin.test.assertEquals

/**
 * Every PayCraft HttpClient on Android (the Supabase client, /config, the edge-function calls) takes the engine Ktor
 * finds on the classpath. It must be OkHttp: CIO checks the server certificate with the hostname-less
 * `checkServerTrusted(chain, authType)`, which Android refuses ("Domain specific configurations require that hostname
 * aware checkServerTrusted…") as soon as the host app's network security config has any `<domain-config>` — every
 * PayCraft call then failed in such an app (seen on device with the sample app, 2026-12-09).
 */
class AndroidHttpEngineTest {

    @Test
    fun defaultAndroidEngineIsOkHttp() {
        val client = HttpClient()
        try {
            // By name, so a regression reports the engine it got (CIOEngine) instead of failing to compile.
            assertEquals("io.ktor.client.engine.okhttp.OkHttpEngine", client.engine::class.qualifiedName)
        } finally {
            client.close()
        }
    }
}
