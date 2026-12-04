package com.mobilebytelabs.paycraft.ui

import com.mobilebytelabs.paycraft.config.ProviderDto
import com.mobilebytelabs.paycraft.model.BillingBenefit
import com.mobilebytelabs.paycraft.model.BillingPlan
import com.mobilebytelabs.paycraft.model.BillingState
import com.mobilebytelabs.paycraft.model.SubscriptionStatus

enum class RestoreResult { Success, Failure }

data class PayCraftPaywallState(
    val billingState: BillingState = BillingState.Loading,
    val plans: List<BillingPlan> = emptyList(),
    val benefits: List<BillingBenefit> = emptyList(),
    val selectedPlan: BillingPlan? = null,
    val email: String = "",
    val emailError: String? = null,
    val isSubmitting: Boolean = false,
    val supportEmail: String = "",
    val userEmail: String? = null,
    val errorMessage: String? = null,
    val currentPlanRank: Int = 0,
    val isRestoring: Boolean = false,
    val restoreResult: RestoreResult? = null,
    /** True while the PayCraftRestore modal bottom sheet is visible (legal-footer RESTORE click). */
    val isRestoreSheetVisible: Boolean = false,
    /** Set when Subscribe found this email already paying for the app: restore opens with an "already subscribed" notice. */
    val alreadySubscribedEmail: String? = null,
    /** Cloud-fetched provider list for the provider picker sheet. */
    val suiteProviders: List<ProviderDto> = emptyList(),
    /** Non-null while the provider-picker bottom sheet is open; carries the plan the user tapped. */
    val providerSheetTarget: BillingPlan? = null,
    /**
     * What the picker offers for [providerSheetTarget]: [suiteProviders] minus the ones that cannot charge the
     * buyer's currency (`PayCraft.providersForPlan`). Empty until a Subscribe runs the gate.
     */
    val providerSheetProviders: List<ProviderDto> = emptyList(),
    /**
     * Non-null while the paywall asks for an email a server-minted checkout needs (a Razorpay subscription binds
     * its mandate to a contact) and neither a typed nor a known address exists — a tenant-authored tree need not
     * carry an email field, so the SDK asks here rather than failing with a message nobody can act on.
     */
    val checkoutEmailPrompt: CheckoutEmailPrompt? = null,
    /**
     * Server-derived trial eligibility. Defaults to `true` (optimistic — suppress
     * the trial CTA only after the server explicitly says the user is ineligible,
     * never block first-time users behind a network roundtrip). The ViewModel
     * sets this to the result of `PayCraftService.isTrialEligible(serverToken)`
     * once on paywall load.
     */
    val isTrialEligible: Boolean = true,
) {
    val isLoggedIn: Boolean get() = userEmail != null
    val isPremium: Boolean get() = billingState is BillingState.Premium
    val subscriptionStatus: SubscriptionStatus?
        get() = (billingState as? BillingState.Premium)?.status
    val isLoading: Boolean get() = billingState is BillingState.Loading || isSubmitting
    val isEmailValid: Boolean get() = email.contains("@") && email.contains(".")

    fun isPlanDisabled(plan: BillingPlan): Boolean = isPremium && plan.rank < currentPlanRank
    fun isPlanActive(plan: BillingPlan): Boolean = isPremium && plan.rank == currentPlanRank
    fun canUpgrade(plan: BillingPlan): Boolean = !isPremium || plan.rank > currentPlanRank
}

/** The checkout waiting on an email: the plan, and the provider the buyer picked (null = the primary binding). */
data class CheckoutEmailPrompt(val plan: BillingPlan, val provider: String?)
