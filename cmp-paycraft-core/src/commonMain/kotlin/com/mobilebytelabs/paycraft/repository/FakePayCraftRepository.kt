/*
 * Copyright 2026 MobileByteLabs
 *
 * This Source Code Form is subject to the terms of the Mozilla Public License, v. 2.0.
 * If a copy of the MPL was not distributed with this file,
 * You can obtain one at https://mozilla.org/MPL/2.0/.
 */
package com.mobilebytelabs.paycraft.repository

import com.mobilebytelabs.paycraft.config.CouponDto
import com.mobilebytelabs.paycraft.core.EntitlementSnapshot
import com.mobilebytelabs.paycraft.core.PaywallPresentation
import com.mobilebytelabs.paycraft.core.SubscriptionActivated
import com.mobilebytelabs.paycraft.core.TrialSnapshot
import com.mobilebytelabs.paycraft.model.BillingPlan
import com.mobilebytelabs.paycraft.model.BillingState
import com.mobilebytelabs.paycraft.model.Entitlement
import com.mobilebytelabs.paycraft.model.EntitlementSummary
import com.mobilebytelabs.paycraft.model.EntitlementTier
import com.mobilebytelabs.paycraft.model.OAuthProvider
import com.mobilebytelabs.paycraft.model.SubscriptionActionResult
import com.mobilebytelabs.paycraft.model.SubscriptionState
import com.mobilebytelabs.paycraft.model.SubscriptionStatus
import com.mobilebytelabs.paycraft.network.CouponClient
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharedFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow

/**
 * In-memory [PayCraftRepository] for consumer unit tests and `@Preview`s.
 *
 * ## Why this ships in the MAIN artifact, not a test fixture
 *
 * The framework rule this facade replaced required each consumer to hand-write a repository, and the
 * stated reason was testability: an app-owned interface could be faked. Removing that wrapper is only
 * honest if testability moves WITH it. A fake behind `testImplementation` would not reach a
 * consumer's `commonTest` without extra wiring, so it lives here — the cost is a handful of KB in the
 * production artifact, which is cheaper than every consumer keeping a 200-line wrapper to stay
 * testable.
 *
 * ## Use
 *
 * ```kotlin
 * val repo = FakePayCraftRepository(premium = true)
 * // …exercise the ViewModel…
 * repo.setPremium(false)   // flip mid-test; collectors see it
 * ```
 *
 * [checkout] and [manageSubscription] record their calls rather than performing them, so a test can
 * assert that a tap reached the SDK without opening anything.
 */
class FakePayCraftRepository(
    premium: Boolean = false,
    billingState: BillingState = if (premium) {
        BillingState.Premium(
            SubscriptionStatus(isPremium = true),
        )
    } else {
        BillingState.Free
    },
    subscriptionStatus: SubscriptionStatus = SubscriptionStatus(isPremium = premium),
    inTrial: Boolean = false,
    entitlement: EntitlementSummary = EntitlementSummary(
        tier = if (inTrial) {
            EntitlementTier.TRIAL
        } else if (premium) {
            EntitlementTier.PREMIUM
        } else {
            EntitlementTier.FREE
        },
    ),
    plans: List<BillingPlan> = emptyList(),
    /** Starting consumable balances by sku. Mutable mid-run via [setBalance]. */
    balances: Map<String, Int> = emptyMap(),
    /** Skus owned outright at construction. Mutable mid-run via [setOwned]. */
    ownedSkus: Set<String> = emptySet(),
    /**
     * What [restore] returns. Null → [restore] throws, so the unhappy path is testable too.
     *
     * A `var`, and settable mid-run via [setRestoreResult], because the retry wiring a host screen
     * builds around restore (fail → show error → user taps Retry → succeed) cannot be exercised by
     * a fake whose outcome is fixed at construction. Same reasoning as the state mutators below.
     */
    private var restoreResult: Entitlement? = null,
) : PayCraftRepository {

    private val _isPremium = MutableStateFlow(premium)
    private val _billingState = MutableStateFlow(billingState)
    private val _subscriptionStatus = MutableStateFlow(subscriptionStatus)
    private val _isInTrial = MutableStateFlow(inTrial)
    private val _plans = MutableStateFlow(plans)
    private val _entitlement = MutableStateFlow(entitlement)
    private val _balances = MutableStateFlow(balances)
    private val _ownedSkus = MutableStateFlow(ownedSkus)

    override val isPremium: StateFlow<Boolean> = _isPremium.asStateFlow()
    override val billingState: StateFlow<BillingState> = _billingState.asStateFlow()
    override val subscriptionStatus: StateFlow<SubscriptionStatus> = _subscriptionStatus.asStateFlow()
    override val isInTrial: StateFlow<Boolean> = _isInTrial.asStateFlow()
    override val plans: StateFlow<List<BillingPlan>> = _plans.asStateFlow()
    override val entitlement: StateFlow<EntitlementSummary> = _entitlement.asStateFlow()
    override val balances: StateFlow<Map<String, Int>> = _balances.asStateFlow()
    override val ownedSkus: StateFlow<Set<String>> = _ownedSkus.asStateFlow()

    /** Every [checkout] call, in order — assert a tap reached the SDK. */
    val checkoutCalls: MutableList<Pair<BillingPlan, String?>> = mutableListOf()

    /** Every [manageSubscription] call, in order. */
    val manageSubscriptionCalls: MutableList<String?> = mutableListOf()

    /** Count of [refresh] calls, with the `force` flag each time. */
    val refreshCalls: MutableList<Boolean> = mutableListOf()

    override fun checkout(plan: BillingPlan, email: String?) {
        checkoutCalls += plan to email
    }

    /** Count of [restore] calls — assert a Retry actually re-fired it, not just re-rendered. */
    var restoreCallCount: Int = 0
        private set

    override suspend fun restore(): Entitlement {
        restoreCallCount++
        return restoreResult
            ?: error("FakePayCraftRepository: no restoreResult configured for this test")
    }

    override fun manageSubscription(email: String?) {
        manageSubscriptionCalls += email
    }

    /** The URL a test wants [manageSubscriptionUrl] to report. Null models "nowhere to send them". */
    var manageSubscriptionUrlResult: String? = null
    override fun manageSubscriptionUrl(email: String?): String? = manageSubscriptionUrlResult

    /** What [cancelSubscription] answers; every call is recorded in [cancelCalls]. */
    var cancelResult: SubscriptionActionResult = SubscriptionActionResult.Done(plan = null, effective = null)
    var cancelCalls: Int = 0
        private set

    override suspend fun cancelSubscription(email: String?): SubscriptionActionResult {
        cancelCalls++
        return cancelResult
    }

    /** What [changePlan] answers; every requested sku is recorded in [changeCalls]. */
    var changeResult: SubscriptionActionResult = SubscriptionActionResult.Done(plan = null, effective = "now")
    val changeCalls: MutableList<String> = mutableListOf()

    override suspend fun changePlan(sku: String, email: String?): SubscriptionActionResult {
        changeCalls += sku
        return changeResult
    }

    /** Flip to model a server `identity_not_verified` answer (the plan section then shows "Sign in to manage"). */
    val identityNotVerifiedFlow = MutableStateFlow(false)
    override val identityNotVerified: StateFlow<Boolean> get() = identityNotVerifiedFlow

    /** Ad-free is a SEPARATE grant from premium (AC-12), so a test must be able to set it alone. */
    val adFreeFlow = MutableStateFlow(false)
    override val isAdFree: StateFlow<Boolean> get() = adFreeFlow

    /** Coupon verdict a test wants returned; the calls are recorded for assertion. */
    var couponResult: CouponClient.Result? = null
    val applyCouponCalls = mutableListOf<Pair<String, String>>()
    override suspend fun applyCoupon(planId: String, code: String): CouponClient.Result {
        applyCouponCalls += planId to code
        return couponResult ?: error("FakePayCraftRepository.couponResult was not set for this test")
    }

    val setAppliedCouponCalls = mutableListOf<Pair<String, CouponDto?>>()
    override fun setAppliedCoupon(planId: String, coupon: CouponDto?) {
        setAppliedCouponCalls += planId to coupon
    }

    override fun refresh(force: Boolean) {
        refreshCalls += force
    }

    // ── Test-side mutators. Separate from the constructor so a test can flip state MID-run and
    // assert the collector reacted — the thing a gating test actually needs to prove.

    fun setPremium(value: Boolean) {
        _isPremium.value = value
        _subscriptionStatus.value = SubscriptionStatus(isPremium = value)
        _billingState.value =
            if (value) BillingState.Premium(SubscriptionStatus(isPremium = true)) else BillingState.Free
        // Keep the summary coherent: a fake whose isPremium and entitlement.tier could disagree would
        // let a gating test pass against a state the real impl can never produce.
        _entitlement.value = _entitlement.value.copy(
            tier = if (value) EntitlementTier.PREMIUM else EntitlementTier.FREE,
        )
    }

    fun setBillingState(value: BillingState) {
        _billingState.value = value
    }

    /**
     * Change what the NEXT [restore] does. `null` makes it throw.
     *
     * The retry path needs this: a host shows an error on a failed restore and re-fires it when the
     * user taps Retry, and proving the recovery means the second call must be able to succeed where
     * the first failed.
     */
    fun setRestoreResult(value: Entitlement?) {
        restoreResult = value
    }

    fun setInTrial(value: Boolean) {
        _isInTrial.value = value
    }

    fun setPlans(value: List<BillingPlan>) {
        _plans.value = value
    }

    /** Set the gating summary directly — for a test that needs a sub-tier role or a trial end. */
    fun setEntitlement(value: EntitlementSummary) {
        _entitlement.value = value
    }

    companion object {
        /** A minimal active entitlement, for tests that only need [restore] to succeed. */
        fun activeEntitlement(userId: String = "test-user"): Entitlement = Entitlement(
            userId = userId,
            provider = "stripe",
            product = "test_monthly",
            canonicalState = SubscriptionState.Active,
            expiresAt = null,
            willRenew = true,
            latestEventTs = 0L,
        )
    }

    /** Drives the paywall branches without a Koin graph or a real presentation state machine. */
    val paywallPresentationFlow = MutableStateFlow<PaywallPresentation>(PaywallPresentation.Hidden)
    override val paywallPresentation: StateFlow<PaywallPresentation> get() = paywallPresentationFlow

    var presentPaywallCalls = 0
    override fun presentPaywall() {
        presentPaywallCalls++
    }

    val presentPaywallIfNeededCalls = mutableListOf<String?>()
    override fun presentPaywallIfNeeded(entitlement: String?) {
        presentPaywallIfNeededCalls += entitlement
    }

    var dismissPaywallCalls = 0
    override fun dismissPaywall() {
        dismissPaywallCalls++
    }

    val onAppOpenCalls = mutableListOf<Pair<EntitlementSnapshot, TrialSnapshot>>()
    override fun onAppOpen(entitlement: EntitlementSnapshot, trial: TrialSnapshot) {
        onAppOpenCalls += entitlement to trial
    }

    // ── Identity ─────────────────────────────────────────────────────────────────────────────────

    val userEmailFlow = MutableStateFlow<String?>(null)
    override val userEmail: StateFlow<String?> get() = userEmailFlow

    /** Recorded AND applied: a test asserting re-binding needs userEmail to actually change. */
    val logInCalls = mutableListOf<String>()
    override fun logIn(email: String) {
        logInCalls += email
        userEmailFlow.value = email
    }

    var logOutCalls = 0
    override fun logOut() {
        logOutCalls++
        userEmailFlow.value = null
        // Sign-out drops the entitlement with the identity — a fake that kept premium would let a
        // test pass while the real app showed the next user the previous user's state.
        setPremium(false)
    }

    val loginWithOAuthCalls = mutableListOf<Pair<OAuthProvider, String>>()
    override suspend fun loginWithOAuth(provider: OAuthProvider, idToken: String) {
        loginWithOAuthCalls += provider to idToken
    }

    /** What [checkTrialEligibility] should answer. Defaults to eligible, the commonest case. */
    var trialEligible: Boolean = true
    override suspend fun checkTrialEligibility(): Boolean = trialEligible

    val subscriptionActivatedFlow = MutableSharedFlow<SubscriptionActivated>(replay = 1)
    override val subscriptionActivated: SharedFlow<SubscriptionActivated> get() = subscriptionActivatedFlow

    var confirmDeviceTransferCalls = 0
    override suspend fun confirmDeviceTransfer() {
        confirmDeviceTransferCalls++
        // The real one moves the entitlement HERE, so the fake must too. A fake that counted the
        // call without flipping premium would let a conflict-resolution test pass while the real
        // screen stayed locked after a successful transfer.
        setPremium(true)
    }

    var revokeCurrentDeviceCalls = 0
    override suspend fun revokeCurrentDevice() {
        revokeCurrentDeviceCalls++
        // Releasing the slot drops the entitlement on THIS device, same reasoning as logOut.
        setPremium(false)
    }

    /** Every [spend] call, in order — assert quantity AND the idempotency key the host chose. */
    val spendCalls: MutableList<Triple<String, Int, String>> = mutableListOf()

    /** Seed or change a balance mid-run (e.g. simulate the webhook grant landing). */
    fun setBalance(sku: String, balance: Int) {
        _balances.value = _balances.value + (sku to balance)
    }

    /** Reads straight from the seeded map — a fake has no server to ask. Absent sku reads 0. */
    override suspend fun refreshBalance(sku: String): Int = _balances.value[sku] ?: 0

    /** Seed or change ownership mid-run (e.g. simulate the purchase being verified, or refunded). */
    fun setOwned(sku: String, owned: Boolean) {
        _ownedSkus.value = if (owned) _ownedSkus.value + sku else _ownedSkus.value - sku
    }

    override suspend fun refreshOwnership(sku: String): Boolean = sku in _ownedSkus.value

    /**
     * Mirrors the real contract closely enough to test the host against it:
     *  - insufficient funds is [Result.failure], never an exception (AR-012);
     *  - a REPLAYED idempotency key returns the current balance without debiting again (AR-011),
     *    so a host's retry path can be exercised without double-charging the fake.
     */
    override suspend fun spend(sku: String, quantity: Int, idempotencyKey: String): Result<Int> {
        if (spendCalls.any { it.third == idempotencyKey }) {
            return Result.success(_balances.value[sku] ?: 0)
        }
        spendCalls += Triple(sku, quantity, idempotencyKey)
        val current = _balances.value[sku] ?: 0
        if (current < quantity) {
            return Result.failure(IllegalStateException("insufficient_balance: have $current, need $quantity"))
        }
        val next = current - quantity
        _balances.value = _balances.value + (sku to next)
        return Result.success(next)
    }

    /** Earn ids already honoured, so a replay is a no-op exactly as the server's key makes it. */
    val earnCalls: MutableList<Triple<String, Int, String>> = mutableListOf()

    /** Optional ceiling, mirroring the server's daily cap. Null = uncapped. */
    var dailyEarnCap: Int? = null

    override suspend fun earn(sku: String, quantity: Int, eventId: String): Int {
        if (earnCalls.any { it.third == eventId }) return _balances.value[sku] ?: 0
        earnCalls += Triple(sku, quantity, eventId)
        val current = _balances.value[sku] ?: 0
        // Clamp like the server: an honest client at its ceiling gets less than it asked for and
        // no error, so a host that treats "granted < requested" as a failure is wrong here too.
        val cap = dailyEarnCap
        val granted = if (cap == null) quantity else minOf(quantity, maxOf(cap - current, 0))
        val next = current + granted
        _balances.value = _balances.value + (sku to next)
        return next
    }
}
