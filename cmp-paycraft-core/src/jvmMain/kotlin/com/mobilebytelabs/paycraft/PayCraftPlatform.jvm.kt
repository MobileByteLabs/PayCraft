package com.mobilebytelabs.paycraft

import java.awt.Desktop
import java.net.URI

actual object PayCraftPlatform {
    actual fun openUrl(url: String, onResult: (Boolean) -> Unit) {
        // A headless JVM (CI, a server) has no Desktop; `browse` itself throws when no browser is registered.
        val opened = Desktop.isDesktopSupported() &&
            runCatching { Desktop.getDesktop().browse(URI(url)) }.isSuccess
        onResult(opened)
    }
}
