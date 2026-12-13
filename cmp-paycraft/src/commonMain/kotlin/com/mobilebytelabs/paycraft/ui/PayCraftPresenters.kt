/*
 * Copyright 2026 MobileByteLabs
 *
 * This Source Code Form is subject to the terms of the Mozilla Public License, v. 2.0.
 * If a copy of the MPL was not distributed with this file,
 * You can obtain one at https://mozilla.org/MPL/2.0/.
 */
package com.mobilebytelabs.paycraft.ui

import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import com.mobilebytelabs.paycraft.PayCraft
import com.mobilebytelabs.paycraft.repository.PayCraftRepository
import com.mobilebytelabs.paycraft.ui.components.PayCraftManageDevices

/**
 * The SDK's own presentation of the paywall and the restore sheet.
 *
 * ## Owning it, not signalling it
 *
 * [PayCraft.presentPaywall] only flips [PayCraft.paywallPresentation], a flow the host has to
 * observe and render. Most hosts do not — cappy, the first consumer, never reads it at all — so a
 * surface that merely CALLS it absorbs the tap into nothing. [PayCraftTeaseGate] already learned this
 * and renders its own sheet; these presenters are that lesson applied to every other surface, so an
 * Upgrade or Restore affordance the SDK draws is one the SDK can actually complete.
 *
 * `presentPaywall()` is still called, for the analytics and state trigger other SDK surfaces read.
 *
 * ## Why a composable that returns a lambda
 *
 * A sheet has to be EMITTED somewhere in the tree, and the state driving it has to outlive the tap.
 * Returning the trigger from the same call that emits the sheet keeps both in one place, so a caller
 * writes two lines instead of owning a `var showRestore` and remembering to render the sheet:
 *
 * ```kotlin
 * val showRestore = rememberRestorePresenter()
 * TextButton(onClick = showRestore) { Text(copy.restoreLabel) }
 * ```
 *
 * This is the shape that let [PayCraftRestore] become internal: a host no longer places the sheet,
 * so it no longer needs to name it.
 */
@Composable
internal fun rememberRestorePresenter(signInOnly: Boolean = false): () -> Unit {
    var visible by remember { mutableStateOf(false) }
    // Emitted unconditionally; PayCraftRestore itself returns early when not visible, BEFORE
    // resolving anything from Koin. That early return is what keeps a @Preview of a host screen
    // containing one from needing a started graph.
    PayCraftRestore(visible = visible, onDismiss = { visible = false }, signInOnly = signInOnly)
    return remember { { visible = true } }
}

/**
 * The paywall half. See [rememberRestorePresenter] for why this owns presentation. [placement] names the SDK surface
 * that opened it (`settings`, `plan_banner`) — the `trigger` on its paywall events — since no host code runs to say so.
 */
@Composable
internal fun rememberPaywallPresenter(placement: String? = null): () -> Unit {
    var visible by remember { mutableStateOf(false) }
    PayCraftSheet(visible = visible, onDismiss = { visible = false })
    return remember(placement) {
        {
            if (placement != null) PayCraft.paywallPlacement = placement
            // Both: the flow for anything observing it, and the sheet for the user who tapped.
            PayCraft.presentPaywall()
            visible = true
        }
    }
}

/**
 * "Your devices": a bottom sheet listing the subscription's active devices ([PayCraftManageDevices]).
 * Owns its own visibility like [rememberRestorePresenter], and composes nothing until opened, so a
 * @Preview of a host screen needs no Koin graph.
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
internal fun rememberDevicesPresenter(repository: PayCraftRepository): () -> Unit {
    var visible by remember { mutableStateOf(false) }
    if (visible) {
        ModalBottomSheet(onDismissRequest = { visible = false }) {
            PayCraftManageDevices(repository = repository)
        }
    }
    return remember { { visible = true } }
}
