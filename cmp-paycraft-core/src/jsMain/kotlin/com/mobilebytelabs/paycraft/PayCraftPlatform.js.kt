package com.mobilebytelabs.paycraft

import kotlinx.browser.window

actual object PayCraftPlatform {
    actual fun openUrl(url: String, onResult: (Boolean) -> Unit) {
        // `window.open` answers null when a popup blocker swallowed the tab — the browser's only refusal signal.
        onResult(window.open(url, "_blank") != null)
    }
}
