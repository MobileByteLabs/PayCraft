package com.mobilebytelabs.paycraft.ui

object PayCraftTestTags {
    // Screen-level containers
    const val PAYWALL_SCREEN = "paycraft_paywall_screen"

    /** The ModalBottomSheet hosting the paywall (PayCraftPaywallSheet) — owns scrim + chrome. */
    const val PAYWALL_SHEET = "paycraft_paywall_sheet"
    const val PREMIUM_STATUS_SCREEN = "paycraft_premium_status_screen"

    // Loading / states
    const val LOADING_INDICATOR = "paycraft_loading_indicator"
    const val ERROR_MESSAGE = "paycraft_error_message"

    /** BillingState.PaymentPending surface — store took the order, money has not cleared. */
    const val PAYMENT_PENDING = "paycraft_payment_pending"

    /** The "you don't need to buy again" line — the anti-duplicate-purchase guarantee. */
    const val PAYMENT_PENDING_REASSURANCE = "paycraft_payment_pending_reassurance"

    /** BillingState.BillingIssue surface — a renewal charge failed; the card needs updating. */
    const val BILLING_ISSUE = "paycraft_billing_issue"
    const val BILLING_ISSUE_CTA = "paycraft_billing_issue_cta"

    /** The "TEST MODE — sandbox only" banner, shown whenever PayCraft.mode is Test (SDK sandbox switch). */
    const val PAYWALL_TEST_MODE_BANNER = "paycraft_paywall_test_mode_banner"

    /** The email prompt a server-minted checkout opens when no address is known. */
    const val CHECKOUT_EMAIL_PROMPT = "paycraft_checkout_email_prompt"
    const val CHECKOUT_EMAIL_FIELD = "paycraft_checkout_email_field"
    const val CHECKOUT_EMAIL_SUBMIT = "paycraft_checkout_email_submit"

    // Plan selection
    const val PLAN_SELECTOR_ROW = "paycraft_plan_selector_row"
    const val PLAN_CARD_PREFIX = "paycraft_plan_card_" // append plan.id
    const val PLAN_CARD_POPULAR_BADGE = "paycraft_plan_popular_badge"
    const val PLAN_CARD_PRICE = "paycraft_plan_card_price"
    const val PLAN_CARD_NAME = "paycraft_plan_card_name"
    const val PLAN_CARD_INTERVAL = "paycraft_plan_card_interval"
    const val PLAN_CARD_TRIAL_CHIP = "paycraft_plan_card_trial_chip"
    const val TRIAL_BANNER = "paycraft_trial_banner"

    // Benefits list
    const val BENEFITS_LIST = "paycraft_benefits_list"
    const val BENEFIT_ITEM_PREFIX = "paycraft_benefit_item_" // append index

    // Email input
    const val EMAIL_INPUT_SECTION = "paycraft_email_input_section"
    const val EMAIL_TEXT_FIELD = "paycraft_email_text_field"
    const val EMAIL_ERROR_TEXT = "paycraft_email_error_text"

    // Actions
    const val SUBSCRIBE_BUTTON = "paycraft_subscribe_button"
    const val LOGIN_BUTTON = "paycraft_login_button"
    const val LOGOUT_BUTTON = "paycraft_logout_button"
    const val MANAGE_SUBSCRIPTION_BUTTON = "paycraft_manage_subscription_button"

    // ── Subscription settings section (PayCraftPlanSection) ─────────────────────────────
    // A host that renders the section with its OWN row components should reuse these tags, so a
    // device flow asserting "the user can reach cancel" works the same across every consumer.
    const val SUBSCRIPTION_SETTINGS = "paycraft_subscription_settings"
    const val SUBSCRIPTION_STATUS_ROW = "paycraft_subscription_status_row"

    /** Price + billing interval — "₹1259 per year", or "From ₹89 per week" for a free user. */
    const val SUBSCRIPTION_PLAN_LINE = "paycraft_subscription_plan_line"

    /** Billing owner — "Billed through Google Play". Absent for a free user. */
    const val SUBSCRIPTION_BILLED_THROUGH = "paycraft_subscription_billed_through"
    const val SUBSCRIPTION_MANAGE_ROW = "paycraft_subscription_manage_row"
    const val SUBSCRIPTION_UPGRADE_ROW = "paycraft_subscription_upgrade_row"
    const val SUBSCRIPTION_RESTORE_ROW = "paycraft_subscription_restore_row"
    const val CONTACT_SUPPORT_BUTTON = "paycraft_contact_support_button"
    const val REFRESH_BUTTON = "paycraft_refresh_button"
    const val DISMISS_BUTTON = "paycraft_dismiss_button"
    const val CLEAR_ERROR_BUTTON = "paycraft_clear_error_button"

    // Premium status card
    const val PREMIUM_STATUS_CARD = "paycraft_premium_status_card"
    const val PREMIUM_PLAN_LABEL = "paycraft_premium_plan_label"
    const val PREMIUM_EXPIRY_LABEL = "paycraft_premium_expiry_label"
    const val PREMIUM_RENEWAL_LABEL = "paycraft_premium_renewal_label"
    const val PREMIUM_PROVIDER_LABEL = "paycraft_premium_provider_label"
    const val PREMIUM_EMAIL_LABEL = "paycraft_premium_email_label"

    // PayCraftGate / PayCraftAdGate. One tag per OUTCOME, because a test must be able
    // to tell "resolving" from "locked" and "ad grant" from "subscribed" — and a gate that silently
    // serves gated content reads as a pass if two outcomes share a tag.
    const val GATE_UNLOCKED = "paycraft_gate_unlocked"
    const val GATE_LOCKED = "paycraft_gate_locked"
    const val GATE_RESOLVING = "paycraft_gate_resolving"
    const val GATE_REWARDED_CHOICE = "paycraft_gate_rewarded_choice"
    const val GATE_AD_PLAYING = "paycraft_gate_ad_playing"
    const val GATE_WATCH_AD_BUTTON = "paycraft_gate_watch_ad_button"
    const val GATE_UPGRADE_BUTTON = "paycraft_gate_upgrade_button"

    // PayCraftTeaseGate. SOFT_LOCKED is distinct from GATE_LOCKED on purpose: a soft gate still
    // renders the content, so a test asserting "locked" must be able to tell "content hidden behind a
    // paywall" from "content visible but its tap redirected" — the two have opposite requirements.
    const val GATE_SOFT_LOCKED = "paycraft_gate_soft_locked"
    const val GATE_SOFT_SHIELD = "paycraft_gate_soft_shield"
    const val GATE_PLUS_CHIP = "paycraft_gate_plus_chip"

    // PREMIUM_GUARD_* and PAYWALL_GUARD_* lived here, superseded by the GATE_* tags above and
    // kept only so the deprecated guards compiled. Those guards are gone (2026-10-18), and a tag
    // nothing emits is a tag a test can assert forever without ever rendering it.

    // Banner paywall (DisplayMode.Banner)
    const val BANNER_PAYWALL = "paycraft_banner_paywall"
    const val BANNER_LABEL = "paycraft_banner_label"

    // Phase 3 — Shimmer skeleton system (AC-5, AC-6, AC-14)

    /** Root tag on the paywall Loading-branch skeleton (PaywallSkeleton). */
    const val PAYWALL_SHIMMER = "paywall_shimmer"

    /** Root tag on the product-list Loading-branch skeleton (ProductListSkeleton). */
    const val PRODUCT_LIST_SHIMMER = "product_list_shimmer"

    /** Per-placeholder tag on each item inside ProductListSkeleton — count matches loaded items. */
    const val PRODUCT_LIST_ITEM_SHIMMER = "product_list_item_shimmer"

    /** Root tag on the compact banner Loading-branch shimmer strip. */
    const val BANNER_SHIMMER = "banner_shimmer"

    // Phase 3 — Product-list surface (AC-7)

    /** Root tag on the ProductList composable — the first-class plans surface. */
    const val PRODUCT_LIST = "product_list"

    /** Per-item tag on each product row inside ProductList. */
    const val PRODUCT_LIST_ITEM = "product_list_item"

    /** Tag on the trial-eligibility badge + microcopy shown above the CTA. */
    const val TRIAL_BADGE = "trial_badge"

    /**
     * Tag on the per-plan trial-terms line ("N-day free trial, then $X/interval")
     * rendered under a trial-eligible plan card. Play Subscriptions-policy
     * disclosure: names the post-trial price + billing cadence ON the offer itself.
     */
    const val PRODUCT_LIST_TRIAL_TERMS = "product_list_trial_terms"

    /** Tag on the single dominant paywall CTA button (ProductList.Continue). */
    const val PAYWALL_CTA = "paywall_cta"

    /**
     * Tag on the buyer-facing checkout failure line.
     *
     * Exists so a failed Continue is ASSERTABLE. Without it the tree paywall swallowed every
     * checkout error — the VM recorded the reason, the screen never changed, and a test could not
     * tell a working button from a dead one.
     */
    const val CHECKOUT_ERROR = "paywall_checkout_error"

    /** Tag on the "recommended" ring highlight — asserts exactly one recommended plan (AC-7). */
    const val PRODUCT_LIST_RECOMMENDED = "product_list_recommended"

    /** Tag on the annual-plan savings badge ("Save X%" vs monthly baseline). */
    const val SAVINGS_BADGE = "savings_badge"

    // ── Phase 3b — paywall-state assertion pairs (AC-28) ────────────────────────────────────
    // Each state's golden is paired with a NAMED assertion on one of these tags. A golden alone
    // proves a bitmap was written, not that the state rendered the thing that defines it — the
    // pair is what makes "the device-conflict screen exists" mean "it shows the conflicting
    // device and a way out".

    /** The account whose subscription is in conflict. */
    const val DEVICE_CONFLICT_EMAIL = "paycraft_device_conflict_email"

    /** The OTHER device holding the subscription — the fact the old two-line body discarded. */
    const val DEVICE_CONFLICT_DEVICE_NAME = "paycraft_device_conflict_device_name"

    /** Support address — the Gate 2 fallback for anyone OAuth cannot serve. */
    const val DEVICE_CONFLICT_SUPPORT_EMAIL = "paycraft_device_conflict_support_email"

    /** Resolution gate 1 — OAuth. */
    const val DEVICE_CONFLICT_GATE_OAUTH_GOOGLE = "paycraft_device_conflict_gate_oauth_google"
    const val DEVICE_CONFLICT_GATE_OAUTH_APPLE = "paycraft_device_conflict_gate_oauth_apple"

    /** Resolution gate 2 — emailed one-time code. */

    /** Resolution gate 3 — manual transfer via support. */
    const val DEVICE_CONFLICT_GATE_SUPPORT = "paycraft_device_conflict_gate_support"

    /**
     * Ownership-verified confirmation exits.
     *
     * There was an OWNERSHIP_VERIFIED_DIALOG tag here too, on a dialog wrapper no template ever
     * called — all four render the content inline. Unused public API that nobody can tell is unused
     * is a trap for the next reader, so both went.
     */
    const val OWNERSHIP_VERIFIED_CONFIRM = "paycraft_ownership_verified_confirm"
    const val OWNERSHIP_VERIFIED_CANCEL = "paycraft_ownership_verified_cancel"

    /** Empty-products surface — replaces a disabled CTA with an explanation and a way forward. */
    const val EMPTY_PRODUCTS_MESSAGE = "paycraft_empty_products_message"
    const val EMPTY_PRODUCTS_RETRY = "paycraft_empty_products_retry"

    /** Premium-arm entitlement operations. MANAGE_SUBSCRIPTION_BUTTON already exists — reused. */
    const val PAYWALL_RESTORE_BUTTON = "paycraft_paywall_restore_button"

    // Post-purchase account link (PLAN-paycraft-native-identity D4)
    const val LINK_ACCOUNT_SCREEN = "paycraft_link_account_screen"
    const val LINK_ACCOUNT_APPLE = "paycraft_link_account_apple"
    const val LINK_ACCOUNT_GOOGLE = "paycraft_link_account_google"
    const val LINK_ACCOUNT_NOT_NOW = "paycraft_link_account_not_now"
    const val LINK_ACCOUNT_DONE = "paycraft_link_account_done"

    // D6 sign-in states (PLAN-paycraft-verified-identity), shared by restore / link / conflict.
    const val SIGN_IN_WAITING = "paycraft_sign_in_waiting"
    const val SIGN_IN_WAITING_CANCEL = "paycraft_sign_in_waiting_cancel"
    const val SIGN_IN_CANCELLED = "paycraft_sign_in_cancelled"
    const val SIGN_IN_FAILED = "paycraft_sign_in_failed"
    const val OWNERSHIP_VERIFIED = "paycraft_ownership_verified"

    /** The "Your devices" row of the settings plan section. */
    const val SUBSCRIPTION_DEVICES_ROW = "paycraft_subscription_devices_row"

    /** The "Sign out" button of one active device in the device-limit list. */
    fun deviceRemove(deviceRef: String): String = "paycraft_device_remove_$deviceRef"

    // ── Exit survey + win-back offer (paycraft-paywall-analytics) ─────────────────────────────
    const val EXIT_SURVEY = "paycraft_exit_survey"
    const val EXIT_SURVEY_SKIP = "paycraft_exit_survey_skip"
    const val EXIT_SURVEY_OTHER_FIELD = "paycraft_exit_survey_other_field"
    const val EXIT_SURVEY_SEND = "paycraft_exit_survey_send"
    const val EXIT_SURVEY_MESSAGE = "paycraft_exit_survey_message"
    const val EXIT_SURVEY_BACK = "paycraft_exit_survey_back"
    const val WINBACK_OFFER = "paycraft_winback_offer"
    const val WINBACK_CLAIM = "paycraft_winback_claim"
    const val WINBACK_DECLINE = "paycraft_winback_decline"

    fun exitReason(code: String): String = "paycraft_exit_reason_$code"

    /** Phase 3a resilience surfaces, tagged here so AC-28 can pair all eleven states. */
    const val CONFIG_FAILED_MESSAGE = "paycraft_config_failed_message"
    const val CONFIG_FAILED_RETRY = "paycraft_config_failed_retry"

    /** The escape offered when the failure is NOT retryable — see ConfigUnavailable. */
    const val CONFIG_FAILED_DISMISS = "paycraft_config_failed_dismiss"

    /** Config is healthy but the tenant has no active plans — see PlansUnavailable. */
    const val NO_PLANS_MESSAGE = "paycraft_no_plans_message"
    const val NO_PLANS_DISMISS = "paycraft_no_plans_dismiss"
    const val OFFLINE_MESSAGE = "paycraft_offline_message"
    const val STALE_MESSAGE = "paycraft_stale_message"
    const val STALE_REFRESH = "paycraft_stale_refresh"

    /** Consumable balances + the non-subscription store (coin packs, one-time unlocks). */
    const val BALANCE = "paycraft_balance"
    const val STORE_SECTION = "paycraft_store_section"
    const val EARN_SECTION = "paycraft_earn_section"
    const val EARN_BUTTON = "paycraft_earn_button"
    const val STORE_PRODUCT_ROW = "paycraft_store_product_row"
    const val STORE_EMPTY = "paycraft_store_empty"
    const val PRODUCT_GATE_UNLOCKED = "paycraft_product_gate_unlocked"
    const val SUBSCRIPTION_TEST_CHIP = "paycraft_subscription_test_chip"

    /** The "Change plan" row of the settings plan section (Stripe / Razorpay subscriber, SDK 3.1.0). */
    const val PLAN_CHANGE = "paycraft_plan_change"

    /** The "Cancel plan" row (Stripe / Razorpay subscriber, still renewing). */
    const val PLAN_CANCEL = "paycraft_plan_cancel"

    /** The "Sign in to manage" row, shown after the server answered identity_not_verified. */
    const val PLAN_SIGN_IN_TO_MANAGE = "paycraft_plan_sign_in_to_manage"

    /** The destructive confirm button of the cancel dialog. */
    const val PLAN_CANCEL_CONFIRM = "paycraft_plan_cancel_confirm"

    /** The "Keep plan" dismiss button of the cancel dialog. */
    const val PLAN_KEEP = "paycraft_plan_keep"

    /** The Confirm button of the change-plan sheet. */
    const val CHANGE_PLAN_SHEET_CONFIRM = "paycraft_change_plan_sheet_confirm"

    /** One selectable plan in the change-plan sheet. */
    fun changePlanOption(sku: String): String = "paycraft_change_plan_option_$sku"
}
