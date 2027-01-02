package com.mobilebytelabs.paycraft.ui.components

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import com.mobilebytelabs.paycraft.generated.resources.Res
import com.mobilebytelabs.paycraft.generated.resources.paycraft_paywall_test_mode
import com.mobilebytelabs.paycraft.ui.PayCraftTestTags
import org.jetbrains.compose.resources.stringResource

/** Deep amber — the same test-mode colour [com.mobilebytelabs.paycraft.ui.PayCraftPlanBanner] uses. */
private val TestModeOrange = Color(0xFFFF6F00)

/**
 * The "TEST MODE — sandbox only, no real charges" strip shown across the top of the paywall whenever
 * [com.mobilebytelabs.paycraft.PayCraft.mode] is Test (SDK sandbox switch, part 4).
 *
 * Extracted from the inline banner inside `PayCraftPaywallComposable` so it can be render-tested on
 * its own (PaywallStateMatrixTest) without booting the global SDK singleton into Test mode. The call
 * site keys its visibility off `PayCraft.mode` — the one authoritative test/live signal — so EVERY
 * test checkout is marked, not only a Stripe-test one (the old `StripeProvider` cast missed Razorpay
 * and the sandbox provider entirely).
 */
@Composable
fun TestModeBanner(modifier: Modifier = Modifier) {
    Box(
        modifier = modifier
            .fillMaxWidth()
            .testTag(PayCraftTestTags.PAYWALL_TEST_MODE_BANNER)
            .background(TestModeOrange)
            .padding(horizontal = 16.dp, vertical = 6.dp),
        contentAlignment = Alignment.Center,
    ) {
        Text(
            text = stringResource(Res.string.paycraft_paywall_test_mode),
            style = MaterialTheme.typography.labelSmall,
            color = Color.White,
            fontWeight = FontWeight.Bold,
            textAlign = TextAlign.Center,
        )
    }
}
