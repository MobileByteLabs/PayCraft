/*
 * Copyright 2026 MobileByteLabs
 *
 * This Source Code Form is subject to the terms of the Mozilla Public License, v. 2.0.
 * If a copy of the MPL was not distributed with this file,
 * You can obtain one at https://mozilla.org/MPL/2.0/.
 */
package com.mobilebytelabs.paycraft.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.Close
import androidx.compose.material.icons.outlined.Lock
import androidx.compose.material.icons.outlined.SwapHoriz
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.RadioButton
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import com.mobilebytelabs.paycraft.generated.resources.Res
import com.mobilebytelabs.paycraft.generated.resources.paycraft_error_unknown
import com.mobilebytelabs.paycraft.generated.resources.paycraft_plan_action_cancel
import com.mobilebytelabs.paycraft.generated.resources.paycraft_plan_action_cancel_confirm_body
import com.mobilebytelabs.paycraft.generated.resources.paycraft_plan_action_cancel_confirm_title
import com.mobilebytelabs.paycraft.generated.resources.paycraft_plan_action_cancel_subtitle
import com.mobilebytelabs.paycraft.generated.resources.paycraft_plan_action_change
import com.mobilebytelabs.paycraft.generated.resources.paycraft_plan_action_change_subtitle
import com.mobilebytelabs.paycraft.generated.resources.paycraft_plan_action_keep
import com.mobilebytelabs.paycraft.generated.resources.paycraft_plan_action_sign_in
import com.mobilebytelabs.paycraft.generated.resources.paycraft_plan_action_sign_in_subtitle
import com.mobilebytelabs.paycraft.generated.resources.paycraft_plan_action_sign_in_subtitle_here
import com.mobilebytelabs.paycraft.generated.resources.paycraft_plan_change_confirm
import com.mobilebytelabs.paycraft.generated.resources.paycraft_plan_change_current
import com.mobilebytelabs.paycraft.generated.resources.paycraft_plan_change_scheduled
import com.mobilebytelabs.paycraft.model.BillingPlan
import com.mobilebytelabs.paycraft.model.EntitlementSummary
import com.mobilebytelabs.paycraft.model.EntitlementTier
import com.mobilebytelabs.paycraft.model.SubscriptionActionResult
import com.mobilebytelabs.paycraft.model.SubscriptionStatus
import com.mobilebytelabs.paycraft.repository.PayCraftRepository
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.launch
import org.jetbrains.compose.resources.stringResource

// In-app cancel and change-plan for a Stripe / Razorpay subscriber (SDK 3.1.0). Same shape as
// rememberDevicesPresenter: each presenter emits its own dialog / sheet and hands back only the trigger, so the plan
// section needs no host wiring and composes nothing until opened. Every server answer is handled in one place for
// both actions — applyActionResult.

/**
 * Wires Change plan / Cancel plan / Sign in to manage for [rememberSubscriptionSettingsState]. `cancelledHere` and
 * `scheduled` show a cancel / a dated change at once, before the forced refresh the facade starts reaches the card.
 */
@Composable
internal fun rememberInAppPlanActions(
    repo: PayCraftRepository,
    entitlement: EntitlementSummary,
    status: SubscriptionStatus,
    plans: List<BillingPlan>,
    copy: PlanSectionCopy,
    supporting: String,
    todayAt: String,
): InAppPlanActions {
    val identityLocked by repo.identityNotVerified.collectAsState()
    var cancelledHere by remember { mutableStateOf(false) }
    var scheduled by remember { mutableStateOf<Pair<String, String>?>(null) }
    val currentSku = entitlement.planSku ?: status.plan
    val targets = changeablePlans(plans)
    val provider = providerFor(entitlement.tier, status.provider)
    val cancelled = entitlement.tier == EntitlementTier.PREMIUM &&
        (cancelledHere || (status.expiresAt != null && !status.willRenew))
    val actions = subscriptionActionsFor(
        entitlement.tier,
        provider,
        cancelled,
        identityLocked,
        targets.count { it.sku != currentSku },
    )
    val endsOn = status.expiresAt?.let { formatRenewalDate(it, todayAt) }
    val planName = plans.firstOrNull { it.sku == currentSku }?.name ?: copy.premiumLabel
    val showSignIn = rememberRestorePresenter(signInOnly = true)
    val showCancel = rememberCancelPlanPresenter(repo, planName, endsOn) { cancelledHere = true }
    val showChange = rememberChangePlanPresenter(repo, targets, currentSku, copy) { plan, effective ->
        // "now" → the refreshed card shows the new plan; a date → say when it switches (Razorpay, cycle end).
        scheduled = effective?.takeIf { it != "now" }?.let { plan.name to it }
    }
    val scheduledLine = scheduled?.let { (name, iso) ->
        stringResource(Res.string.paycraft_plan_change_scheduled, name, formatDate(iso))
    }
    val endingLine = endsOn?.takeIf { cancelledHere }?.let(copy::expiresOn)
    return InAppPlanActions(
        cancelled = cancelled,
        supportingText = scheduledLine ?: endingLine ?: supporting,
        onChangePlan = showChange.takeIf { actions.change },
        onCancel = showCancel.takeIf { actions.cancel },
        cancelSubtitle = endsOn?.let { stringResource(Res.string.paycraft_plan_action_cancel_subtitle, planName, it) },
        // The row's job is a sign-in: the restore sheet is the SDK's verified sign-in (Google / Apple →
        // identity-token), which verifies this device. It used to call manageSubscription(), a no-op for
        // Stripe with no portal.
        onSignInToManage = showSignIn.takeIf { actions.signInToManage },
        // Offer the provider's page only when one exists (the plan section's Manage row opens it).
        signInSubtitle = provider?.takeIf { repo.manageSubscriptionUrl() != null }
            ?.let { stringResource(Res.string.paycraft_plan_action_sign_in_subtitle, storeDisplayName(it)) }
            ?: stringResource(Res.string.paycraft_plan_action_sign_in_subtitle_here),
    )
}

/**
 * The plan card's title. A subscriber sees the plan they hold ("Starter"), not the tenant's one premium label:
 * device check 2026-12-10 showed "Creator" on a Starter subscription because SoReelX's label names its top tier.
 * The label stays the fallback for a plan missing from the catalogue (retired, or not loaded yet).
 */
internal fun statusLabelFor(
    tier: EntitlementTier,
    planSku: String?,
    plans: List<BillingPlan>,
    copy: PlanSectionCopy,
): String = when (tier) {
    EntitlementTier.FREE -> copy.freeLabel
    EntitlementTier.TRIAL -> copy.trialLabel
    EntitlementTier.PREMIUM -> plans.firstOrNull { it.sku == planSku }?.name ?: copy.premiumLabel
}

/** Visibility + in-flight + error of one action surface; [submit] runs the request and applies its answer. */
private class ActionUi(private val scope: CoroutineScope, private val repository: PayCraftRepository) {
    var visible by mutableStateOf(false)
    var inFlight by mutableStateOf(false)
    var failed by mutableStateOf(false)

    fun open() {
        failed = false
        visible = true
    }

    fun dismiss() {
        if (!inFlight) visible = false
    }

    fun submit(request: suspend () -> SubscriptionActionResult, onDone: (SubscriptionActionResult.Done) -> Unit) {
        inFlight = true
        failed = false
        scope.launch {
            val result = request()
            inFlight = false
            applyActionResult(result, repository, close = { visible = false }, fail = { failed = true }, done = onDone)
        }
    }
}

@Composable
private fun rememberActionUi(repository: PayCraftRepository): ActionUi {
    val scope = rememberCoroutineScope()
    return remember(repository) { ActionUi(scope, repository) }
}

/**
 * The cancel confirmation: "Cancel Pro?" / "You keep Pro until 14 Nov. It will not renew." with Keep plan and an
 * error-tinted Cancel plan that shows a spinner while the request is in flight. [onCancelled] runs on success so
 * the card can show the plan as ending at once, before the forced refresh lands.
 */
@Composable
internal fun rememberCancelPlanPresenter(
    repository: PayCraftRepository,
    planName: String,
    endsOn: String?,
    onCancelled: () -> Unit,
): () -> Unit {
    val ui = rememberActionUi(repository)
    if (ui.visible) {
        AlertDialog(
            onDismissRequest = ui::dismiss,
            title = { Text(stringResource(Res.string.paycraft_plan_action_cancel_confirm_title, planName)) },
            text = {
                Column {
                    // No period end known → no date to promise; the title alone asks the question.
                    endsOn?.let {
                        Text(stringResource(Res.string.paycraft_plan_action_cancel_confirm_body, planName, it))
                    }
                    if (ui.failed) ErrorLine()
                }
            },
            dismissButton = {
                TextButton(
                    onClick = ui::dismiss,
                    enabled = !ui.inFlight,
                    modifier = Modifier.testTag(PayCraftTestTags.PLAN_KEEP),
                ) { Text(stringResource(Res.string.paycraft_plan_action_keep)) }
            },
            confirmButton = {
                Button(
                    onClick = { ui.submit({ repository.cancelSubscription() }) { onCancelled() } },
                    enabled = !ui.inFlight,
                    colors = ButtonDefaults.buttonColors(
                        containerColor = MaterialTheme.colorScheme.error,
                        contentColor = MaterialTheme.colorScheme.onError,
                    ),
                    modifier = Modifier.testTag(PayCraftTestTags.PLAN_CANCEL_CONFIRM),
                ) {
                    InFlightLabel(
                        ui.inFlight,
                        stringResource(Res.string.paycraft_plan_action_cancel),
                        MaterialTheme.colorScheme.onError,
                    )
                }
            },
        )
    }
    return remember(ui) { ui::open }
}

/**
 * The change-plan sheet: every subscription plan (name · price per interval · radio), the current one disabled with
 * a "Current" chip, and Confirm. [onChanged] gets the chosen plan and the server's `effective` ("now" or an ISO date).
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
internal fun rememberChangePlanPresenter(
    repository: PayCraftRepository,
    plans: List<BillingPlan>,
    currentSku: String?,
    copy: PlanSectionCopy,
    onChanged: (plan: BillingPlan, effective: String?) -> Unit,
): () -> Unit {
    val ui = rememberActionUi(repository)
    var selected by remember { mutableStateOf<BillingPlan?>(null) }
    if (ui.visible) {
        ModalBottomSheet(onDismissRequest = ui::dismiss) {
            Column(Modifier.fillMaxWidth().padding(horizontal = 24.dp).padding(bottom = 24.dp)) {
                Text(
                    stringResource(Res.string.paycraft_plan_action_change),
                    style = MaterialTheme.typography.titleLarge,
                    fontWeight = FontWeight.SemiBold,
                )
                Spacer(Modifier.height(12.dp))
                plans.forEach { plan ->
                    PlanOption(plan, plan.sku == currentSku, plan.sku == selected?.sku, !ui.inFlight, copy) {
                        selected = plan
                    }
                }
                if (ui.failed) ErrorLine()
                Spacer(Modifier.height(16.dp))
                Button(
                    onClick = {
                        selected?.let { plan ->
                            ui.submit({ repository.changePlan(plan.sku) }) { onChanged(plan, it.effective) }
                        }
                    },
                    enabled = selected != null && !ui.inFlight,
                    modifier = Modifier
                        .fillMaxWidth()
                        .heightIn(min = 48.dp)
                        .testTag(PayCraftTestTags.CHANGE_PLAN_SHEET_CONFIRM),
                ) {
                    InFlightLabel(
                        ui.inFlight,
                        stringResource(Res.string.paycraft_plan_change_confirm),
                        MaterialTheme.colorScheme.onPrimary,
                    )
                }
            }
        }
    }
    return remember(ui) {
        {
            selected = null
            ui.open()
        }
    }
}

/** One plan in the change sheet. The current plan cannot be picked and wears a "Current" chip. */
@Composable
private fun PlanOption(
    plan: BillingPlan,
    current: Boolean,
    selected: Boolean,
    enabled: Boolean,
    copy: PlanSectionCopy,
    onSelect: () -> Unit,
) {
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .heightIn(min = 56.dp)
            .selectable(selected = selected, enabled = enabled && !current, role = Role.RadioButton, onClick = onSelect)
            .testTag(PayCraftTestTags.changePlanOption(plan.sku)),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        RadioButton(selected = selected, onClick = null, enabled = !current)
        Column(Modifier.weight(1f)) {
            Text(plan.name, style = MaterialTheme.typography.bodyLarge, fontWeight = FontWeight.Medium)
            Text(
                "${plan.price} ${copy.perInterval(plan.interval)}",
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
        }
        if (current) {
            Text(
                stringResource(Res.string.paycraft_plan_change_current),
                style = MaterialTheme.typography.labelSmall,
                color = MaterialTheme.colorScheme.onSecondaryContainer,
                modifier = Modifier
                    .background(MaterialTheme.colorScheme.secondaryContainer, RoundedCornerShape(6.dp))
                    .padding(horizontal = 8.dp, vertical = 3.dp),
            )
        }
    }
}

/** The request failed: one line in the error colour; the surface stays open so the buyer can retry or leave. */
@Composable
private fun ErrorLine() {
    Spacer(Modifier.height(8.dp))
    Text(
        stringResource(Res.string.paycraft_error_unknown),
        color = MaterialTheme.colorScheme.error,
        style = MaterialTheme.typography.bodySmall,
    )
}

/** A button label that becomes a spinner while the request is in flight. */
@Composable
private fun InFlightLabel(inFlight: Boolean, label: String, color: Color) {
    if (inFlight) {
        CircularProgressIndicator(modifier = Modifier.size(18.dp), strokeWidth = 2.dp, color = color)
    } else {
        Text(label)
    }
}

/**
 * In-app Change plan / Cancel plan for a Stripe / Razorpay subscriber, or "Sign in to manage" once the server
 * refused this device as not the subscriber. Each row is null-gated in [PlanSectionState], so for a store
 * subscription, a free user or a trial this draws nothing. Cancel is the one destructive row: its label and glyph
 * take the theme's error colour.
 */
@Composable
internal fun SubscriptionActionRows(state: PlanSectionState, theme: PayCraftPlanSectionTheme) {
    state.onChangePlan?.let { open ->
        HorizontalDivider(color = MaterialTheme.colorScheme.outlineVariant)
        TappableRow(
            stringResource(Res.string.paycraft_plan_action_change),
            PayCraftTestTags.PLAN_CHANGE,
            theme,
            Icons.Outlined.SwapHoriz,
            emphasized = false,
            subtitle = stringResource(Res.string.paycraft_plan_action_change_subtitle),
            onClick = open,
        )
    }
    state.onCancel?.let { open ->
        HorizontalDivider(color = MaterialTheme.colorScheme.outlineVariant)
        TappableRow(
            stringResource(Res.string.paycraft_plan_action_cancel),
            PayCraftTestTags.PLAN_CANCEL,
            theme,
            Icons.Outlined.Close,
            emphasized = false,
            subtitle = state.cancelSubtitle,
            onClick = open,
            destructive = true,
        )
    }
    state.onSignInToManage?.let { open ->
        HorizontalDivider(color = MaterialTheme.colorScheme.outlineVariant)
        TappableRow(
            stringResource(Res.string.paycraft_plan_action_sign_in),
            PayCraftTestTags.PLAN_SIGN_IN_TO_MANAGE,
            theme,
            Icons.Outlined.Lock,
            emphasized = false,
            subtitle = state.signInSubtitle,
            onClick = open,
        )
    }
}

/** Destructive rows take the error colour, the one emphasized row the accent; everything else [default]. */
@Composable
internal fun rowColor(
    destructive: Boolean,
    emphasized: Boolean,
    theme: PayCraftPlanSectionTheme,
    default: Color,
): Color = when {
    destructive -> MaterialTheme.colorScheme.error
    emphasized -> theme.accentColor
    else -> default
}

/**
 * One rule for both actions. Done → close + [done]. IdentityNotVerified → close; the repository's
 * `identityNotVerified` flips and the section swaps Cancel / Change for "Sign in to manage". ManageInStore → close
 * and open the provider / store page, which owns the change. Failed → keep the surface open with the error line.
 */
internal fun applyActionResult(
    result: SubscriptionActionResult,
    repository: PayCraftRepository,
    close: () -> Unit,
    fail: () -> Unit,
    done: (SubscriptionActionResult.Done) -> Unit,
) {
    when (result) {
        is SubscriptionActionResult.Done -> {
            close()
            done(result)
        }

        is SubscriptionActionResult.IdentityNotVerified -> close()

        is SubscriptionActionResult.ManageInStore -> {
            close()
            repository.manageSubscription()
        }

        is SubscriptionActionResult.Failed -> fail()
    }
}
