package com.mobilebytelabs.paycraft

import platform.Foundation.NSURL
import platform.UIKit.UIApplication
import platform.darwin.dispatch_async
import platform.darwin.dispatch_get_main_queue

actual object PayCraftPlatform {
    /**
     * `UIApplication.open(_:options:completionHandler:)`, on the main thread.
     *
     * NOT the one-argument `openURL(_:)`. Current iOS refuses that deprecated call outright and logs
     * "BUG IN CLIENT OF UIKIT … Force returning false" — which is how every Stripe checkout from the
     * paywall on iOS closed the sheet and did nothing, with no attempt recorded (Reels Downloader,
     * 2026-12-04). The completion handler is the ONLY signal that the page actually opened, so it is
     * passed through rather than dropped.
     */
    actual fun openUrl(url: String, onResult: (Boolean) -> Unit) {
        val nsUrl = NSURL.URLWithString(url)
        if (nsUrl == null) {
            onResult(false)
            return
        }
        dispatch_async(dispatch_get_main_queue()) {
            UIApplication.sharedApplication.openURL(
                nsUrl,
                options = emptyMap<Any?, Any>(),
                completionHandler = { opened -> onResult(opened) },
            )
        }
    }
}
