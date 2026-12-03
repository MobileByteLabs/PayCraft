package com.mobilebytelabs.paycraft.ui.components

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.CreditCardOff
import androidx.compose.material3.Button
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.platform.LocalUriHandler
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.mobilebytelabs.paycraft.generated.resources.Res
import com.mobilebytelabs.paycraft.generated.resources.paycraft_billing_issue_body
import com.mobilebytelabs.paycraft.generated.resources.paycraft_billing_issue_body_generic
import com.mobilebytelabs.paycraft.generated.resources.paycraft_billing_issue_cta
import com.mobilebytelabs.paycraft.generated.resources.paycraft_billing_issue_deadline
import com.mobilebytelabs.paycraft.generated.resources.paycraft_billing_issue_reassurance
import com.mobilebytelabs.paycraft.generated.resources.paycraft_billing_issue_title
import com.mobilebytelabs.paycraft.model.BillingState
import com.mobilebytelabs.paycraft.ui.PayCraftTestTags
import com.mobilebytelabs.paycraft.ui.theme.PayCraftTheme
import org.jetbrains.compose.resources.stringResource

/**
 * The surface for [BillingState.BillingIssue]: a renewal (or the first charge after a trial) failed and the
 * provider is retrying. Access is paused — this is the moment to say WHY and give the one action that fixes it.
 *
 * The copy is deliberate: it names the plan when known, says the subscription ENDS on the deadline (server-side
 * dunning window, migration 233), and that access returns by itself once a retry pays — so nobody buys a second
 * subscription to get back in. The button opens the provider's hosted payment page
 * ([BillingState.BillingIssue.updateUrl]); without one it falls back to [onManage] (the app's Manage subscription
 * path).
 */
@Composable
fun BillingIssueContent(state: BillingState.BillingIssue, onManage: () -> Unit, modifier: Modifier = Modifier) {
    val colors = PayCraftTheme.colors
    val uriHandler = LocalUriHandler.current
    Column(
        modifier = modifier
            .fillMaxWidth()
            .padding(horizontal = 24.dp, vertical = 24.dp)
            .testTag(PayCraftTestTags.BILLING_ISSUE),
        horizontalAlignment = Alignment.CenterHorizontally,
    ) {
        BillingIssueEmblem()
        Spacer(Modifier.height(24.dp))
        Text(
            text = stringResource(Res.string.paycraft_billing_issue_title),
            color = colors.onSurface,
            fontSize = 26.sp,
            lineHeight = 32.sp,
            fontWeight = FontWeight.Bold,
            textAlign = TextAlign.Center,
        )
        Spacer(Modifier.height(12.dp))
        Text(
            text = state.plan?.let { stringResource(Res.string.paycraft_billing_issue_body, it) }
                ?: stringResource(Res.string.paycraft_billing_issue_body_generic),
            color = colors.onSurfaceVariant,
            fontSize = 15.sp,
            lineHeight = 22.sp,
            textAlign = TextAlign.Center,
        )
        state.resolveBy?.let { deadline ->
            Spacer(Modifier.height(8.dp))
            Text(
                text = stringResource(Res.string.paycraft_billing_issue_deadline, deadline.take(ISO_DATE_LENGTH)),
                color = colors.onSurfaceVariant,
                fontSize = 13.sp,
                lineHeight = 18.sp,
                textAlign = TextAlign.Center,
            )
        }
        Spacer(Modifier.height(24.dp))
        Button(
            onClick = { state.updateUrl?.let(uriHandler::openUri) ?: onManage() },
            modifier = Modifier.fillMaxWidth().testTag(PayCraftTestTags.BILLING_ISSUE_CTA),
        ) {
            Text(stringResource(Res.string.paycraft_billing_issue_cta))
        }
        Spacer(Modifier.height(12.dp))
        Text(
            text = stringResource(Res.string.paycraft_billing_issue_reassurance),
            color = colors.onSurfaceVariant,
            fontSize = 12.sp,
            lineHeight = 16.sp,
            textAlign = TextAlign.Center,
        )
    }
}

/** The "card off" emblem in an error-tinted circle — the state's glyph, same footprint as the other paywall emblems. */
@Composable
private fun BillingIssueEmblem() {
    Box(
        modifier = Modifier
            .size(72.dp)
            .clip(CircleShape)
            .background(MaterialTheme.colorScheme.errorContainer),
        contentAlignment = Alignment.Center,
    ) {
        Icon(
            imageVector = Icons.Filled.CreditCardOff,
            contentDescription = null,
            tint = MaterialTheme.colorScheme.onErrorContainer,
            modifier = Modifier.size(36.dp),
        )
    }
}

/** `resolve_by` arrives as an ISO-8601 instant; the first ten characters are the calendar date shown. */
private const val ISO_DATE_LENGTH = 10
