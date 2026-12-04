package com.mobilebytelabs.paycraft.presentation

import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.rememberModalBottomSheetState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.mobilebytelabs.paycraft.generated.resources.Res
import com.mobilebytelabs.paycraft.generated.resources.paycraft_checkout_email_body
import com.mobilebytelabs.paycraft.generated.resources.paycraft_checkout_email_cancel
import com.mobilebytelabs.paycraft.generated.resources.paycraft_checkout_email_hint
import com.mobilebytelabs.paycraft.generated.resources.paycraft_checkout_email_title
import com.mobilebytelabs.paycraft.generated.resources.paycraft_continue_cta
import com.mobilebytelabs.paycraft.model.BillingPlan
import com.mobilebytelabs.paycraft.ui.PayCraftTestTags
import com.mobilebytelabs.paycraft.ui.components.PaywallPrimaryButton
import com.mobilebytelabs.paycraft.ui.theme.PayCraftTheme
import org.jetbrains.compose.resources.stringResource

/**
 * Asks for the email a server-minted checkout needs — a Razorpay subscription binds its mandate to a contact, and
 * a tenant-authored paywall tree need not carry an email field. Shown in place of the paywall body (sheet mode) or
 * as [CheckoutEmailBottomSheet] (full screen); [error] is the ViewModel's validation message, if any.
 */
@Composable
fun CheckoutEmailPromptContent(plan: BillingPlan, error: String?, onSubmit: (String) -> Unit, onCancel: () -> Unit) {
    val colors = PayCraftTheme.colors
    var email by rememberSaveable { mutableStateOf("") }
    Column(
        modifier = Modifier
            .fillMaxWidth()
            .padding(start = 20.dp, end = 20.dp, bottom = 24.dp)
            .testTag(PayCraftTestTags.CHECKOUT_EMAIL_PROMPT),
        horizontalAlignment = Alignment.CenterHorizontally,
    ) {
        Text(
            text = stringResource(Res.string.paycraft_checkout_email_title),
            color = colors.onSurface,
            fontSize = 20.sp,
            fontWeight = FontWeight.SemiBold,
            modifier = Modifier.fillMaxWidth(),
        )
        Spacer(Modifier.height(8.dp))
        Text(
            text = stringResource(Res.string.paycraft_checkout_email_body, plan.name),
            color = colors.onSurfaceVariant,
            fontSize = 14.sp,
            lineHeight = 20.sp,
            modifier = Modifier.fillMaxWidth(),
        )
        Spacer(Modifier.height(16.dp))
        OutlinedTextField(
            value = email,
            onValueChange = { email = it },
            label = { Text(stringResource(Res.string.paycraft_checkout_email_hint)) },
            singleLine = true,
            isError = error != null,
            supportingText = error?.let { { Text(it) } },
            keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Email),
            modifier = Modifier.fillMaxWidth().testTag(PayCraftTestTags.CHECKOUT_EMAIL_FIELD),
        )
        Spacer(Modifier.height(16.dp))
        PaywallPrimaryButton(
            text = stringResource(Res.string.paycraft_continue_cta),
            onClick = { onSubmit(email.trim()) },
            modifier = Modifier.fillMaxWidth().testTag(PayCraftTestTags.CHECKOUT_EMAIL_SUBMIT),
        )
        TextButton(onClick = onCancel, modifier = Modifier.fillMaxWidth()) {
            Text(stringResource(Res.string.paycraft_checkout_email_cancel), color = colors.onSurfaceVariant)
        }
    }
}

/** [CheckoutEmailPromptContent] in its own modal sheet — the full-screen paywall is a screen, not a sheet. */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun CheckoutEmailBottomSheet(plan: BillingPlan, error: String?, onSubmit: (String) -> Unit, onCancel: () -> Unit) {
    ModalBottomSheet(
        onDismissRequest = onCancel,
        sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true),
        containerColor = PayCraftTheme.colors.surface,
    ) {
        CheckoutEmailPromptContent(plan = plan, error = error, onSubmit = onSubmit, onCancel = onCancel)
    }
}
