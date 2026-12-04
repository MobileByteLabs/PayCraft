package com.mobilebytelabs.paycraft.ui

import com.mobilebytelabs.paycraft.config.ProviderDto
import com.mobilebytelabs.paycraft.model.BillingPlan
import com.mobilebytelabs.paycraft.model.OAuthProvider

sealed interface PayCraftPaywallAction {
    data class SelectPlan(val plan: BillingPlan) : PayCraftPaywallAction
    data class UpdateEmail(val email: String) : PayCraftPaywallAction
    data object Subscribe : PayCraftPaywallAction

    // ─── Multi-provider picker ────────────────────────────────────────────────

    /** Opens the provider-picker bottom sheet for [plan]. Dispatched by Subscribe when 2+ providers are available. */
    data class ShowProviderSheet(val plan: BillingPlan) : PayCraftPaywallAction

    /** Closes the provider-picker sheet without completing checkout. */
    data object DismissProviderSheet : PayCraftPaywallAction

    /** User selected [provider] in the sheet; proceed to checkout for [plan]. */
    data class CheckoutWithProvider(val plan: BillingPlan, val provider: ProviderDto) : PayCraftPaywallAction

    /** The buyer typed the email a server-minted checkout asked for ([PayCraftPaywallState.checkoutEmailPrompt]). */
    data class SubmitCheckoutEmail(val email: String) : PayCraftPaywallAction

    data object DismissCheckoutEmailPrompt : PayCraftPaywallAction
    data object ManageSubscription : PayCraftPaywallAction
    data object LogIn : PayCraftPaywallAction
    data object LogOut : PayCraftPaywallAction
    data object Dismiss : PayCraftPaywallAction
    data object RefreshStatus : PayCraftPaywallAction
    data object ContactSupport : PayCraftPaywallAction
    data object ClearError : PayCraftPaywallAction
    data class RestoreSubscription(val email: String) : PayCraftPaywallAction
    data object ClearRestoreResult : PayCraftPaywallAction

    /** Opens the SDK's PayCraftRestore modal sheet for users without a logged-in email. */
    data object OpenRestoreSheet : PayCraftPaywallAction
    data object CloseRestoreSheet : PayCraftPaywallAction

    /**
     * The paywall left composition — however it was closed (swipe, back, X, host navigation).
     * Resets the transient surfaces layered over it (restore sheet, provider picker): the
     * ViewModel is host-scoped and outlives the sheet, so without this a paywall closed while
     * restore was showing reopened on restore, every time after.
     */
    data object SurfaceClosed : PayCraftPaywallAction

    // ─── Device conflict resolution ──────────────────────────────────────────

    /**
     * Gate 1: OAuth ownership verification.
     * Client app triggers platform OAuth, then dispatches this with the resulting idToken.
     * On success → billingState = OwnershipVerified → confirmation dialog shown.
     */
    data class LoginWithOAuth(val provider: OAuthProvider, val idToken: String) : PayCraftPaywallAction

    /**
     * Final step: user confirmed "Deactivate [device] and transfer here?" dialog.
     * Executes the device transfer. Only valid when billingState = OwnershipVerified.
     */
    data object ConfirmDeviceTransfer : PayCraftPaywallAction

    /**
     * The subscription is at its device limit and the buyer chose which device to sign out
     * ([com.mobilebytelabs.paycraft.network.ActiveDevice.ref]) so this one takes its seat.
     * Only valid when billingState = OwnershipVerified.
     */
    data class RemoveDeviceAndTransfer(val deviceRef: String) : PayCraftPaywallAction

    /**
     * User cancelled the transfer confirmation dialog.
     * Returns billingState to DeviceConflict (same conflict, no change).
     */
    data object CancelDeviceTransfer : PayCraftPaywallAction

    /**
     * Gate 2: opens a pre-filled support email carrying user email, device name,
     * subscription info and timestamp. Reached by anyone OAuth cannot serve — previously this
     * was only the fallback after the OTP budget was exhausted.
     */
    data object ContactSupportManualTransfer : PayCraftPaywallAction
}
