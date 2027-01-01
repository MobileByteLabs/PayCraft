# PayCraft — Claude Instructions

> Self-hosted, multi-provider billing library for KMP apps.
> "Craft your own billing. Any provider. Any platform. 15 minutes."

## Architecture

```
Client App → PayCraft library → Supabase (source of truth)
Payment Provider (Stripe/Razorpay) → Webhook → Supabase
```

The app NEVER talks to the payment provider directly. It only queries Supabase.
Webhooks keep Supabase in sync with the payment provider.

## Key Files

| File | Purpose |
|------|---------|
| `cmp-paycraft/` | KMP library module |
| `PayCraft.kt` | Singleton config — entry point |
| `core/BillingManager.kt` | Interface — isPremium, logIn, logOut, refreshStatus(force) |
| `core/PayCraftBillingManager.kt` | Implementation — cache-first init + smart sync |
| `core/SyncPolicy.kt` | Tiered sync intervals (weekly/daily/hourly) |
| `provider/PaymentProvider.kt` | Provider interface (Stripe, Razorpay, Custom) |
| `network/PayCraftService.kt` | Supabase RPC calls |
| `persistence/PayCraftStore.kt` | Email + subscription cache interface |
| `persistence/PayCraftSettingsStore.kt` | multiplatform-settings cache implementation |
| `platform/TimeProvider.kt` | expect/actual currentTimeMillis() (6 platforms) |
| `ui/PayCraftPaywall.kt` | Default paywall UI |
| `di/PayCraftModule.kt` | Koin DI module |
| `server/migrations/` | SQL for subscriptions table + RPCs |
| `server/functions/` | Webhook Edge Functions per provider |

## Commands

| Command | Purpose |
|---------|---------|
| `/paycraft-adopt` | **E2E adoption: env + Supabase + provider + client + verify (START HERE)** |
| `/paycraft-adopt-env` | Phase 1: env bootstrap + key validation only |
| `/paycraft-adopt-supabase` | Phase 2: Supabase migrations + webhook only |
| `/paycraft-adopt-stripe` | Phase 3: Stripe test setup only |
| `/paycraft-adopt-razorpay` | Phase 3B: Razorpay setup only |
| `/paycraft-adopt-client` | Phase 4: client app integration only |
| `/paycraft-adopt-verify` | Phase 5: end-to-end verification only |
| `/setup` | Legacy full setup (Supabase + provider) |
| `/setup-stripe` | Create Stripe products, prices, payment links |
| `/setup-razorpay` | Create Razorpay subscription plans |
| `/setup-supabase` | Create table, RPCs, deploy webhook |
| `/add-provider` | Add a new payment provider implementation |
| `/add-plan` | Add a new subscription plan |
| `/verify` | Test entire setup end-to-end |

## Before every commit

Run `./scripts/ci-changed.sh`. It runs the pull request's own checks for the files the branch changed (Kotlin:
`spotlessApply` + `detekt`; `dashboard/`: tsc + eslint + jest; always the zero-leak check) and fixes formatting in
place. Nothing else runs them before a push: the git hooks are not installed by a clone and the session commit
script skips hooks, which is how 13 of 15 PR Check runs went red on formatting alone. A dashboard-only change
does not start Gradle. Module tests: `./scripts/ci-local.sh`.

The macOS jobs (PR "Compile Apple Targets", publish) run on `macos-15-intel`, passed as the `mac-runner` input in
`.github/workflows/{pr-check,gradle,publish}.yml`: GitHub's arm64 macOS pool left jobs unassigned until they were
cancelled, and the `CI_RUNNER_MAC` variable alone did not reach a pull request from a fork. Publishing runs as one
job for all modules (`aggregate-publish`), so a release is never half on Maven Central.

## Provider Design

All providers implement `PaymentProvider` interface:
- `StripeProvider` — uses Stripe Payment Links
- `RazorpayProvider` — uses Razorpay Payment Links
- `CustomProvider` — bring your own checkout URLs

To add a new provider:
1. Implement `PaymentProvider` interface
2. Create webhook Edge Function in `server/functions/{name}-webhook/`
3. Use shared `handleSubscriptionEvent()` from `_shared/subscription-handler.ts`

## Client App Integration

Client apps add PayCraft with:
```kotlin
implementation("io.github.mobilebytelabs:cmp-paycraft:VERSION")
```

Then boot with one line:
```kotlin
PayCraft.initialize(apiKey = "pk_live_…")
```

Products, providers, payment links, pricing, and paywall styling are fetched from
the PayCraft dashboard (https://paycraft.mobilebytesensei.com). For offline previews + UI tests:
`PayCraft.initialize(apiKey = "pk_test_…", backend = PayCraftBackend.Mock(staticConfig = …))`.

> v1.x `PayCraft.configure { … }` was removed in v2.0. Migration:
> [paycraft.mobilebytesensei.com/docs/v2-migration](https://paycraft.mobilebytesensei.com/docs/v2-migration).

## Product SKU naming — single source of truth

A SKU (the catalogue id apps and websites buy by, e.g. `/checkout/?plan=pro-monthly`) is **lowercase
kebab-case, 2–64 characters**: `pro-monthly`, `pro-quarterly`, `pro-semiannual`, `pro-annual`,
`pro-lifetime`, `coins-100`. The **database owns the rule** — migration 179
(`paycraft_sku_is_canonical` + the `tenant_products_sku_convention` trigger) refuses a new or renamed SKU
that breaks it, whichever writer sends it (dashboard, `/v1/products`, MCP, onboarding, SQL).
`dashboard/lib/sku.ts` mirrors the pattern for early form/API errors and `skuFor(tier, interval)` names
tiers; `__tests__/lib/sku.test.ts` fails if the mirror drifts from the migration.

- Store product ids are **not** SKUs: they live in `play_product_id` / `app_store_product_id` with the
  stores' own rules (reverse-DNS, no hyphens on Play).
- SKUs created before 179 (e.g. `com.mobilebytesensei.cappy.sub.week`, `cappy_plus_monthly`) are
  grandfathered — they keep working and can be edited; only a NEW or RENAMED SKU must follow the rule.
- Test fixtures use the convention too (`pro-monthly`, not `pro_monthly`).

## Paywall events, exit survey and win-back — single source of truth

- **Events:** `cmp-paycraft-core/.../analytics/PayCraftEvent.kt` (`PayCraftEventName`, `PayCraftStep`) is THE
  catalog — `paycraft_` + GA4-valid snake_case. SDK code emits the enum, never a string:
  `infra/event-catalog-check.sh` fails on a raw `"paycraft_*"` at an emit call and on a stale server copy
  (`supabase/functions/_shared/event-catalog.ts`, regenerated with `--emit-ts`). `infra/event-pii-check.sh` holds
  every layer an event crosses (fields → `params()` → `eventsBody` → `events` rows → `paywall_events`) to an
  allowlist: no email, name or free text; the buyer is only ever a hash (`user_ref`).
- **Where they go:** PayCraft's own funnel (`events` function → `paywall_events`, migration 180; dashboard
  Analytics) and the app's / site's analytics, which the integrator wires:
  `PayCraft.analyticsListener = PayCraftAnalyticsListener { name, params -> firebaseAnalytics.logEvent(name, params) }`
  (apps), `pc.onEvent((name, params) => gtag("event", name, params))` (sites). `PayCraft.paywallPlacement` names the
  screen that opened the paywall (`trigger`).
- **Exit survey:** `tenant_exit_survey` (181) — edited on dashboard ▸ Paywall ▸ Exit survey and saved only through
  `tenant_exit_survey_save` (183), which owns the rules; `dashboard/lib/exit-survey-config.ts` mirrors them with the
  same error codes. Served in `/config` as `exit_survey`; shown in place of the paywall (mobile) or as a dialog
  (web, `cmp-paycraft-web-ui`'s `showExitSurvey`) at most once per `survey_cap_days` (`exitSurveyDue`, core).
- **Win-back offers:** an answer goes to the `winback` function → `winback_offers` (one per buyer per coupon,
  expiring after `offer_hours`), with the lanes the coupon reaches (`_shared/winback-offer.ts#lanesFor`). Claimed,
  it rides into checkout: `checkout-initiate` applies it (Stripe discount / Razorpay offer; 409 `offer_not_usable`
  → retried at full price), Google Play uses the coupon's offer id, the App Store a server-signed promotional offer.
- **Web:** `cmp-paycraft-web` (≤ 159,800 B, every page) stays free of UI; the checkout page and the survey live in
  `cmp-paycraft-web-ui` (≤ 20 KB, imported lazily by buyers), which depends on the stdlib only and calls the page's
  `PayCraftWeb` through `PayCraftWebApi` — `infra/web-ui-api-check.sh` keeps the two in step,
  `infra/web-bundle-size.sh` holds both budgets.
- **Exit offer (226):** `tenant_exit_survey.exit_offer_{enabled,coupon_id}` (saved by `tenant_exit_offer_save`; the
  Exit survey page's first card). Served as `exit_survey.exit_offer`; on close the paywall shows it FIRST (`winback`
  reasonCode `exit_offer` — no survey answer recorded), the survey only if declined; same `survey_cap_days`. Play counts
  a discount in the base plan's periods (`playRecurrenceCount`): "3 months" fits monthly/quarterly only; `winback`
  moves an Android buyer on a plan the coupon can't reach to the shortest plan it can (`pickOfferPlan`) and returns
  that `sku`. Tests: `ExitOfferFlowTest`, `supabase/tests/226_exit_offer_test.sql`. Web: `WebExitSurvey.exitOffer`
  → `showExitSurvey` asks `answerSurvey("exit_offer")` first (starts the cap, not an answer) and shows the survey on
  No thanks (`ExitSurveyDialogTest`).
- **Web abandon recovery (246):** the OUT-of-session, buyer-directed win-back for the web lane (the exit offer/survey
  above is in-session only; owner alerts go to the owner; this reaches the buyer after they leave). When
  `attempt-stitch` closes a WEB attempt `abandoned`/recoverable-`payment_failed`, the SAME tick runs `attempt-recover`
  (`attempt-recover/{run.ts pure, deps.ts real, index.ts entry}`): `recovery_due` → `recover.ts#recoverable`
  (drops setup/server faults) → mint a win-back offer with the tenant's **dedicated** recovery coupon
  (`tenant_recovery_config.coupon_id`) → ask the Worker for the copy (`POST /api/ai/recovery-copy`, the ONLY AI step,
  MBS router `AGENTS` binding — edge can't reach the router; refusal/over-budget/unreachable → `recover.ts#fallbackCopy`,
  so a missing model never skips a buyer) → send ONE email (`_shared/email.ts#abandonRecoveryEmail`, Resend, tenant
  verified sender else PayCraft shared — OQ1) whose CTA deep-links to `${checkout_url}?plan=&pc_offer=` (the web SDK's
  existing `claimOffer`) → `recovery_record` (idempotent on `attempt_ref`). The owner gets an immediate dollar-weighted
  `high_value_abandon` alert (`attempt-alerts/engine.ts`, floor `alerts_high_value_abandon_min_cents`, per-currency —
  NOT USD-normalised, the house convention). The loop closes when the buyer subscribes: the `recovery_close_on_subscribe`
  trigger on `subscriptions` stamps the open recovery `recovered` + revenue. Ledger `attempt_recoveries` (buyer email +
  AI body live HERE, never in `paywall_events`/`attempt_events` — the PII boundary); opt-out `recovery_optouts` +
  `recovery-optout` edge fn (the email's unsubscribe link); `recovery_due` excludes premium buyers, the per-buyer cap
  (`recover_cap_days`) and opt-outs. Default OFF per tenant (`tenant_recovery_config`, saved by
  `tenant_recovery_config_save`; dashboard mirror `dashboard/lib/recovery.ts`, Settings + funnel at `/recovery`,
  `/api/recovery`). Knobs: `recover_{lookback_min,cap_days,offer_hours,ai_budget_usd}`, `alerts_high_value_abandon_*`.
  Not 100%/110% — it maximises *recoverable* recovery; the provider's hosted page stays un-instrumentable. Tests:
  `246_web_abandon_recovery_test.sql`, `__tests__/{attempt-recover,high-value-abandon}.test.ts`, `__tests__/lib/recovery.test.ts`.
- **Store coupon periods:** `dashboard/lib/coupon-periods.ts#couponPeriodCount` is the one rule for both stores (Play
  `recurrenceCount`, App Store `numberOfPeriods`): counted in the plan's own period, a plan the duration doesn't fit is
  skipped. App Store coupons are PROMOTIONAL offers (`appstore-coupon-sync.ts`, `subscriptionPromotionalOffers`,
  offer code `cpn.<code>` stored in `appstore_offer_ids` = what `winback` signs) — never introductory offers, which
  Apple gives every new subscriber.
- **Trial → paid (228):** `entitlement_records.trial_started_at` / `trial_converted_at`, stamped by the
  `entitlement_trial_stamps` trigger on every write path; experiment results add `trial_starts` / `trial_paid`
  (buyer linked by device id or by `user_ref` = hash of tenant + email). Test `supabase/tests/228_trial_conversion_test.sql`.
- **GA4 on the dashboard:** tenants add PayCraft's service account — the org Firebase account
  (`firebase-adminsdk-fbsvc@prod-applications-c7f87.iam.gserviceaccount.com`; alias `paycraft-ga4-service-account` →
  vault `mbs-firebase-service-account`, env `PAYCRAFT_GA4_SA_JSON`, raw or base64 JSON) — as a Viewer on their property; `tenant_ga4_connections` (184) stores only the property id, plus (190) the `stream_ids` that are the tenant's when one property holds several apps — every report (`ga4Overview`) is then filtered by `streamId`.
- **PayCraft's own site analytics:** paycraft.mobilebytesensei.com reports to GA4 stream "PayCraft Production"
  (`G-546MLX2N39`, stream 15137829546) — separate from tenants' properties above. The id is public and lives in
  `deploy-cloud.yml` (`env.PAYCRAFT_GA_ID` → `NEXT_PUBLIC_GA_ID`, inlined at build; the build refuses a missing one) and
  `components/google-analytics.tsx` renders nothing without it. `cloud-smoke.yml` fails if the loader leaves the page.
- **Attribution forwarding (server → the app's ad platforms):** verified lifecycle events — trial start, purchase,
  renewal, refund — go from `reconcileEntitlement()` (the one path every Play / App Store / web-PSP event takes) to
  GA4 (Firebase Measurement Protocol, by `app_instance_id`) and AppsFlyer (S2S events, by `appsflyer_id`) via
  `_shared/attribution.ts` (pure `detectTransition` + payload builders; best-effort sender that never fails a
  webhook; sandbox and untenanted events never sent). Migration 208: `tenant_attribution_integrations` (secret
  pgcrypto-encrypted, write-only — Settings ▸ Ad attribution, `/api/settings/attribution`), `device_attribution_ids`
  (posted by `PayCraft.setAttributionIds(...)` → `attribution-ids` function, apiKey + device token) and
  `attribution_forwards` (UNIQUE integration/provider/txn/kind/period = at most once; `no_ids`/`failed` retried on
  the transaction's next event). `value` = the product's catalogue price, omitted when unknown. Web-PSP refunds are
  not forwarded (the PSP status vocab has no refund). Tests: `__tests__/attribution.test.ts`, `AttributionIdsSyncTest`.

## Paywall A/B experiments — single source of truth

- **What a variant is:** an OFFERING (088) — which plans, at which prices. Migration 206 `paywall_experiments`
  (`key`, `status` draft → running → stopped, `variants` `[{key, weight, offering_id}]`); at most ONE running per
  tenant (partial unique index). Rules live in `paywall_experiment_save` / `paywall_experiment_set_status` (error
  codes `experiment_*`), mirrored by `dashboard/lib/experiments.ts`; only a draft is editable and a stopped test
  never restarts. Dashboard ▸ Paywall ▸ Experiments (`/api/experiments`).
- **Assignment is the SDK's:** `/config` serves the running experiment as `experiment` (`paywall_experiment_public_get`);
  `config/Experiment.kt` hashes `key:deviceId` (FNV-1a) into the weights and `PayCraft.applySuiteConfig` — the one
  door every config passes through — makes the variant's offering current and drops products only OTHER variants
  sell. A missing offering or no experiment leaves the paywall unchanged.
- **Pre-selected plan (221):** a variant may carry `default_sku` (inside `variants`; checked on save to be an active
  plan its offering sells — `experiment_default_sku_unknown`). It rides on `ExperimentAssignment.defaultSku` (dropped
  when the variant doesn't sell it) and `PayCraftPaywallViewModel` (`initialSelectedPlan` / `applyDefaultPlan`) opens
  on it ahead of `popular_plan_sku` and the workflow's `is_selected_by_default`. The web SDK doesn't apply experiments.
- **Release-less A/B tests (227):** a variant may also carry `exit_offer` (false = no win-back discount),
  `exit_offer_coupon_id` (its own discount) and `paywall_template` (branded-stack | minimal | premium | dark); errors
  `experiment_exit_offer_invalid` / `experiment_exit_coupon_unknown` / `experiment_template_unknown`. The SERVER
  resolves a device's arm (`_shared/experiment-arm.ts#assignArm` — byte-for-byte the SDK's FNV-1a `assign`; parity
  pinned by `ExperimentArmParityTest` + `__tests__/experiment-arm.test.ts`) and applies it: `/config?deviceId=` returns
  the arm's design and discount (`applyArm`; the SDK sends its device id from 3.0.17), and `winback` picks the arm's
  coupon from the answer's `deviceRef` (`armCoupon` — so win-back discount tests reach apps already installed). The
  SDK applies only offering + `default_sku` itself; new arm settings are server-only, never an app release. Results add
  `offer_views`, `offer_accepts`, `revenue` per currency. `paywall_experiment_promote` makes an arm the default
  (offering, popular plan, exit offer, template — the published tree is unpublished, the draft kept) and stops the test.
  Dashboard templates: `EXPERIMENT_TEMPLATES` in `lib/experiments.ts`. Tests: `__tests__/lib/experiment-templates.test.ts`,
  `supabase/tests/227_experiment_templates_test.sql`.
- **Failure reasons in alerts (229):** every alert explains a failure through `_shared/failure-reason.ts#failureReason`
  (error_class + error_code → `cause` ∈ declined | store | network | buyer | setup | server | unknown, a sentence and a
  fix). Play codes arrive as `<connect|query|launch|purchase>_<BillingResponseCode>`; card decline codes are Stripe's.
  The hourly `decline_digest` is titled "payments failed" unless every reason is a real refusal, lists each reason
  with its count and countries (the summary's `reasons`, country from the attempt's paywall events), and keeps its
  kind for alert prefs. Add a code there, never a raw code in an alert. Tests: `__tests__/failure-reason.test.ts`.
- **AI audit lifecycle (230):** `analytics_findings.status` is suggested → in_progress → implemented → verified, or
  dismissed (`open` / `fixed` still accepted as inputs). A re-run refreshes suggested / in-progress findings only.
  Implemented, verified and dismissed need a note; verified only when live data since the fix confirms it. Admins move
  findings on the Analytics page (`analytics_finding_set_status`, admin-gated); the command and API keys use PATCH
  `/v1/analytics/findings`. Tests: `supabase/tests/230_analytics_finding_lifecycle_test.sql`,
  `__tests__/lib/analytics-findings-api.test.ts`.
- **PayCraft AI chat (231):** `/ai` + the bubble run `lib/ai/agent.ts`. Every model call goes through the MBS AI router
  (`mbs-ai-agents`, Service Binding `AGENTS`, reelexport `services/ai-agents`), which owns the provider keys and ALL
  fallback (Claude → Workers AI) — PayCraft holds no model key, names no model and writes no fallback: one `text.json`
  task per step (the router has no native tool calling) with `tier: "fast"` (floor) + `preferTier: "best"`, so the
  router picks the model (Opus in practice) and can fall back to free lanes. The step schema must stay strict-mode
  compatible (`additionalProperties:false`, all properties required) or an OpenAI-style lane refuses it as bad-input.
  Each turn's router attempts land in `tenant_audit_log` (`paycraft_ai.ask` → `after_jsonb.route` / `.error`); reads run through the paycraft_* MCP tools with a 10-minute key minted per
  turn (`tenant_api_key_create`, as the member) and deleted after; writes become proposals applied only by
  `/api/ai/confirm` (owner/admin). Subscribers, entitlements, audit log, attach_provider and create_app are not
  offered. Chats: `ai_conversations` / `ai_messages`, per user per app, written by the server only.
  Tests: `__tests__/lib/ai-agent.test.ts`, `supabase/tests/231_ai_chat_test.sql`.
- **Operational knobs come from rconfig (2026-12-02):** alert thresholds, rate limits, outbound timeouts/retries, store-sync
  bounds, AI-chat limits, the insights price table and the Stage-B pricing switch are SERVER-ONLY parameters of the
  PayCraft app in rconfig (app `129f39cb-…`, 72 keys, published prod v1). Edge functions read them through
  `supabase/functions/_shared/rconfig.ts`, the Worker through `dashboard/lib/rconfig.ts`: `knob("key")` is synchronous
  and answers the published value or the in-code DEFAULT; `ready()` is awaited once per cron-driven handler (alerts,
  stitch, store-sync, insights, health, /api/ai/ask) and refreshes on age, because neither runtime keeps a timer alive
  between invocations. No token → defaults, unreachable → defaults, failed refresh → last good snapshot. Adding a knob =
  add the key + shipped value to DEFAULTS, read it with `knob()`, then create the parameter in rconfig (server-only) and
  publish — an unpublished key is just its default. Token: vault alias `paycraft-rconfig-token` → `RCONFIG_TOKEN`
  (supabase_edge + `cloudflare-secrets.map`); `RCONFIG_ENV` is a wrangler var (prod / staging). Per-tenant columns,
  security lifetimes, provider API caps, published contracts and SQL-only values (pg_cron cadences, canary thresholds)
  stay in code/DB on purpose. `/health` reports `rconfig_knobs` (version + age, or "defaults"). Tests:
  `supabase/functions/__tests__/rconfig.test.ts`, `dashboard/__tests__/lib/rconfig.test.ts`.
- **Failed renewals are billing issues (233, SDK 3.0.19):** `invoice.payment_failed` (Stripe) opens ONE
  `billing_issues` row per subscription (`_shared/billing-issues.ts`): the subscriber is emailed once ("Payment failed.
  Update your card to keep <plan>.", hosted invoice link), the owner gets a `billing_issue` alert, and the deadline is
  now + rconfig knob `billing_dunning_window_days` (default 3; 0 = cancel at once). Access is already gone — `past_due`
  → on_billing_retry is not entitled. `invoice.paid` resolves it `recovered`; `billing-dunning` (pg_cron hourly) cancels
  at Stripe past the deadline (`cancelled`, "ended" email); `subscription.deleted` with an open issue → `provider_ended`.
  The SDK asks `get_billing_issue` when the device is NOT premium and renders `BillingState.BillingIssue` (plan, updateUrl,
  resolveBy) through `BillingIssueContent` / the banner strip instead of a bare Free; `isPremium` stays false. A
  status-only Stripe event now keeps the row's plan (`subscription-handler.ts`) — it used to write product "unknown".
  Tests: `__tests__/billing-issues.test.ts`, `supabase/tests/233_billing_issues_test.sql`, `BillingIssueStateTest.kt`,
  `PaywallStateMatrixTest.billing_issue_render` (golden `paywall_billing_issue.png`).
- **Opening a URL reports its result (SDK 3.0.20):** every browser-bound link goes through `PayCraft.openUrlReporting`
  → `PayCraftPlatform.openUrl(url, onResult)`; a refusal is published on `PayCraft.urlOpenRefusals` and the paywall
  shows an error + fails the attempt (error class `url_open` / `os_refused`). iOS uses
  `UIApplication.open(_:options:completionHandler:)` on the main thread — the deprecated `openURL(_:)` is refused by
  current iOS ("Force returning false") and silently killed every Stripe checkout. `openUrlReporting` also flushes the
  analytics queue first — the browser suspends the app before the 5 s flush timer, so an unflushed `checkout_start`
  was lost on every immediate hand-off. Never call `PayCraftPlatform.openUrl` from a checkout path directly.
  Test seam: `PayCraft.urlOpener`. Tests: `UrlOpenRefusedTest`.
- **"Choose how to pay" (SDK 3.0.20):** the sheet lists `PayCraft.providersForPlan(plan)` — web providers with a payment
  link OR a Stripe price / Razorpay plan in `PayCraft.activeCurrency` (`ProductDto` now carries the per-currency id maps;
  `PayCraftContract.chargeableCurrencies(ProductDto, test)`), or the one `/config` bound. One eligible → no sheet, checkout
  with that provider; a picked provider with no static link → `PayCraft.serverCheckoutUrl(plan, email, provider)`
  (the SAME server-minted path as the primary binding; `checkout-initiate` receives `provider`). Test seam:
  `PayCraft.serverCheckoutOverride`. Android digital never shows the sheet (anti-steering unchanged). A binding's
  `provider` is a METHOD (`stripe_card`); `providerIdFor` maps it to the configured provider before any link lookup.
  Tests: `ProviderCheckoutPathTest`, `ChargeableCurrenciesDtoTest`. **Attempts for the web lane** are opened by the
  `events` function from `paycraft_checkout_start` and closed by `paycraft_purchase_fail`
  (`_shared/payment-attempts.ts#syncAttemptFromFunnelEvent`, `__tests__/funnel-attempts.test.ts`). **Sample app
  (iOS)** launch args: `paycraft_api_key`, `paycraft_locale`, `paycraft_break_links=1`.
- **Paywall coverage (234):** a subscription / lifetime product is packaged into the current offering at insert
  (`tenant_products_default_package` trigger, `tenant_products_assign_package`; 151's mapping). `tenant_paywall_coverage(tenant)`
  lists active products whose role has no `package` node in `published_workflow` — served as `/api/v1/readiness`
  `paywall_gaps`, the Paywall page banner, and `POST /api/products` `paywall_gap` (the form shows it before leaving).
  `dashboard/lib/paywall-coverage.ts`. Tests: `supabase/tests/234_paywall_coverage_test.sql`,
  `__tests__/lib/paywall-coverage.test.ts`, `__tests__/api/products/create.test.ts`.
- **planSwitch:** `winback` moves an Android offer to a plan the coupon covers (`pickOfferPlan`) only when the app sends
  `planSwitch: true` (app SDK ≥ 3.0.17, which follows the returned `sku`); an older app on a plan without the coupon's
  Play offer gets no offer — its Play client would drop the foreign offer id and charge full price.
- **Results:** every paywall event carries `experiment` + `variant` (`PayCraft.activeExperiment` → `PayCraftEvent` →
  `events` → `paywall_events`); `paywall_experiment_results` counts distinct devices per step, live mode only, inside
  the run window. Tests: `ExperimentAssignmentTest`, `ExperimentDefaultPlanTest`, `supabase/tests/206_paywall_experiments_test.sql`, `221_experiment_default_plan_test.sql`.

## App Store refund requests

- Apple's `CONSUMPTION_REQUEST` (a customer asked for a refund) is answered by `_shared/appstore-consumption.ts` from
  `apple-notification.ts`: Send Consumption Information with only known facts (delivered, subscription period used,
  tenure from `originalPurchaseDate`, the tenant's refund preference), everything else 0 = undeclared.
- Sent only when the tenant turned on `tenants.appstore_consumption_consent` (Apple requires customer consent; default
  off) — Providers ▸ App Store ▸ Refund requests. Every request is logged once per transaction in
  `appstore_consumption_responses` (migration 207). Test: `supabase/functions/__tests__/appstore-consumption.test.ts`.
- Renewal failures, price increases, grace and revocations need no special case: every Apple notification re-fetches
  the status and `appleToCanonical` maps it (`__tests__/store-state-mapping.test.ts` pins each state's access).

## Monthly allowance — metered actions

- A tenant can give each user N free uses of a metered action per calendar month (UTC), e.g. ReelExport's
  `full-edit` (5/month). Migration 189: `entitlement_monthly_allowance` (config) +
  `entitlement_allowance_spends` (the log; "used this month" is a COUNT, never a counter).
- `allowance_spend(device_token, api_key, sku, idempotency_key)` → `pro` | `allowance` | `credit` | `refused`:
  Pro is never metered, then the free uses, then the configured credit-pack balances (`credit_skus`).
  Replays return the original answer; a per-user advisory lock stops two parallel spends taking the
  last free use. `allowance_status` reports used / remaining / credits / `resets_at`.
- Refunds (`allowance_refund`) are service-role only and reach consumers through
  `POST /v1/allowance/refund` with a `pcsk_` key holding `allowance:refund` — a client must never be
  able to claim "your server failed". Configure with `PUT /v1/allowance` (`products:write`).
- **Units + a Pro grant (migration 195)** — for a credits wallet: `allowance_spend_units(token, key, sku, qty, idem)`
  → `{source, quantity, period_units, credit_units}`. `pro_per_month` (NULL = Pro unmetered, the 189 default) gives
  Pro N units a calendar month, spent first; the rest comes from ONE credit balance in the same call; short →
  `refused` with nothing debited. Refund returns both parts. `allowance_status` adds `grant_per_month` /
  `grant_used` / `grant_remaining`. `allowance_spend` (189) is the 1-unit case and still returns text. First
  consumer: ReelExport `credits` (0 free, 300 Pro, packs grant `credits`).
- **A grant per plan (migration 196)** — `plan_grants` JSONB `{ "<plan sku>": units }` on the allowance, set with
  `allowance_set_plan_grants` / `PUT /v1/allowance { plan_grants }`. A Pro caller gets the largest grant among their
  live subscriptions' `plan` values the map lists, else `pro_per_month` (store entitlements carry no plan → fallback).
  NULL map = 195 behaviour. Test `supabase/tests/196_allowance_plan_grants_test.sql`.
- **Subscriber plan change (migration 197 + `subscription-change`)**: `POST /functions/v1/subscription-change?apiKey=`
  `{ token, plan }` moves the caller's live subscription to another plan of the same app — never a second checkout
  (one subscriptions row per email per tenant, so a second checkout double-billed). Stripe: single item's price
  swapped with `proration_behavior=always_invoice`, effective now. Razorpay: `schedule_change_at=cycle_end`
  (mid-cycle proration undocumented); `subscriptions.pending_plan` / `plan_changes_at` carry the switch and
  `subscription_effective_plan()` (read by the 196 grant) applies it when due. Stores → 501. Decisions in
  `subscription-change/change.ts` (deno tests); SQL `supabase/tests/197_subscription_plan_change_test.sql`.
- **Change / cancel need a VERIFIED device (235):** `subscription-change` and `subscription-cancel` resolve the caller
  through `subscription_mutation_caller` (42501 → 403 `identity_not_verified`, `_shared/mutation-caller.ts`), never
  197's `subscription_change_caller` — that one stays for READS only (`allowance_status`). Any new function that moves
  a subscriber's money from a device token uses the mutation caller. **`register_device` reuses a token only for the
  same `device_id` (236)** — email + name + platform are public. Tests: `235_subscription_mutation_verified_test.sql`,
  `236_register_device_reuse_device_id_test.sql`, `__tests__/mutation-caller.test.ts`.
- **SDK 3.1.0 contract:** every request carries `x-paycraft-sdk` (`PayCraftSdkVersion.VALUE`, generated from
  `paycraft.version`; stored as `registered_devices.sdk_version`, never used to decide access). In-app cancel / change
  is `PayCraft.cancelSubscription()` / `changePlan(sku)` → `subscription-cancel` / `subscription-change` with the device
  token → `SubscriptionActionResult` (403 `identity_not_verified` → `IdentityNotVerified(manageUrl)`). Checkout sends
  the stored token as `deviceToken` to `checkout-initiate`. Test: `IdentityEnforcementSdkTest`.
- **Server-side change / cancel (237, scope `subscribers:write`):** `POST /v1/subscribers/{change-plan,cancel}`
  `{ email, plan?, mode? }` → `lib/subscriber-mutation.ts` forwards the SAME pcsk_ bearer to the edge function, which
  re-verifies it (`_shared/mutation-caller.ts#resolveMutationCaller` — ONE door for device and server callers) and
  finds the row with `subscription_server_caller(tenant, email, mode)`. Provider logic stays in the two functions;
  never copy it into the Worker. The AI chat's key never gets this scope.
- **`cancel_subscription` (anon RPC) is a truthful no-op (238):** always `false` — it could only flag our row while the
  provider kept billing, and took no token. Never re-add a write there; a cancel reaches the provider through
  `subscription-cancel` / `/v1/subscribers/cancel`. `get_subscription` returns no provider/customer/tenant/subject ids.
  Remaining device-trusting anon RPCs (premium by email, device eviction, win-back, has_active_subscription) need an
  SDK release that sends identity tokens — versioned like 162, never a server-only cut.

## Timed passes and store one-time purchases — single source of truth

- **A timed pass** is a `one_time` product with `access_duration_hours` (migration 247; DB CHECK: one_time only).
  The window is computed in ONE rule — `GREATEST(now, existing_end) + hours`, so a second pass extends the first:
  SQL `paycraft_timed_period_end` (web PSPs via `subscription-handler.ts`, UPI via migration 250) and its TS mirror
  `timedExpiry` in `_shared/one-time-grant.ts` (stores). Never compute a window anywhere else.
- **A store one-time purchase is one of two things**, decided by the catalogue (`oneTimeKind`): `grant_quantity > 0`
  → UNITS, a balance credited by `handleConsumablePurchase` from the store notification; otherwise → ACCESS, an
  `entitlement_records` row with `expires_at` = the window (null = permanent). Migration 203's premium gate reads
  `expires_at > now()`, which is what lets a pass lapse without any further store event.
- **Lanes:** `register-play-purchase` (`product_type: "inapp"` → purchases.products) and `register-appstore` (signed
  `type` Consumable / Non-Consumable) grant ACCESS and answer 422 `not_a_premium_product` for a units product;
  `google-rtdn` oneTimeProductNotification and Apple `ONE_TIME_CHARGE` take the access branch only for a RESOLVED
  access product and otherwise run the units path unchanged. Refunds: Play voided `productType 0`, Apple
  `REFUND` / `REVOKE` and the daily `store-sync` call `refundOneTimeAccess` (no-op for a units product — spent
  coins are never clawed back). One-time records carry `raw_store_state.kind = "one_time"`; `store-sync` never
  re-reads them through subscriptionsv2.
- **Re-buyable:** the SDK consumes a timed pass on finish (`BillingPlan.isRepurchasable`) and the App Store product
  is created CONSUMABLE (`ascInAppPurchaseType(type, hours)`; immutable at Apple — a pass created before this as
  NON_CONSUMABLE needs a new product id). `/config` serves a one_time as type "lifetime" plus `access_duration_hours`.
- Tests: `__tests__/one-time-grant.test.ts`, `_shared/__tests__/store-sync.test.ts`, `supabase/tests/247_*`, `250_*`,
  `ConsumableCatalogueMappingTest`, `AttemptContractTest`, `dashboard/__tests__/lib/inapp-product-sync.test.ts`.

## Database Migrations — single source of truth

**All SQL migrations live in `supabase/migrations/`.** That is the only directory
`supabase start` / `supabase migration up` read from. Do NOT create a parallel
`dashboard/supabase/migrations/` (or any other mirror) — it produces silent drift:
the Dashboard team writes new RPCs there, `supabase start` never sees them, the
DB stays at the old schema, and `requireTenant()` / Edge Functions fail at runtime
with "RPC not found" instead of a clear migration error.

Rules:
- New migration → `supabase/migrations/NNN_descriptive_name.sql`. Bump NNN by 1.
- Edits to existing migrations are forbidden once applied in any environment;
  add a follow-up migration instead.
- Every migration must be **idempotent**: `CREATE TYPE` wrapped in
  `DO $$ … pg_type WHERE typname … $$`, `CREATE POLICY` preceded by
  `DROP POLICY IF EXISTS`, `ADD CONSTRAINT` wrapped in
  `DO $$ … pg_constraint WHERE conname … $$`. This survives `supabase db reset`
  and partial-apply recovery.
- Track applied state via `supabase_migrations.schema_migrations` (auto-managed).
  Inspect with: `docker exec supabase_db_PayCraft psql -U postgres -d postgres
  -c "SELECT version FROM supabase_migrations.schema_migrations ORDER BY version"`.
