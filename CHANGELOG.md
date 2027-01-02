# Changelog

## Unreleased

### Sandbox part 4 — the SDK test-key switch + a visible marker
- **The sandbox is now a pay option the SDK offers.** `/config` lists a `sandbox` provider in
  `providers[]` in test mode only, appended last (a configured real provider stays primary; when none is
  attached, sandbox is the only option — so a debug build exercises checkout before any Stripe/Razorpay
  account exists). `PayCraft.providersForPlan` offers it in Test mode and never in Live, routing through
  the existing server-checkout lane to `/pay/sandbox`. Previously the sandbox lived only in
  `payment_options`, which the SDK does not read, so a native debug build had no test way to pay.
- **Every test checkout is marked.** The paywall's "TEST MODE — sandbox only, no real charges" banner now
  keys off `PayCraft.mode` (the authoritative debug→Test / release→Live signal), not a `StripeProvider`
  cast — so a debug build paying through Razorpay or the sandbox is marked too, not only a Stripe-test one.
  Extracted to `TestModeBanner` with a render golden.

### MCP is the single source of truth for end-to-end setup
- **`paycraft_adopt`** — a new MCP tool that returns the whole adoption playbook (the backend tool order
  AND the client-SDK integration for the target `platform`), so any MCP client — Claude Desktop, Cursor,
  Claude Code — sets billing up end to end over MCP alone, not only the `/idea-paycraft` coding-agent
  command. The server's `initialize` instructions and `docs/MCP_SERVER.md` point at it first; the README
  gains an "Option C: Claude Desktop / any MCP client" connect section.
- **It stays in step.** `dashboard/lib/adopt-guide.ts` is the one source; `__tests__/lib/adopt-guide.test.ts`
  fails CI if a guide step names an unregistered tool, if `docs/MCP_SERVER.md` drifts from the step list, or
  if the client init line diverges.

### PayCraft sandbox: a built-in test provider and on-demand events
- **Test payment.** In test mode every product's `payment_options` ends with `sandbox` ("Test payment"), and
  `checkout-initiate` takes `provider: "sandbox"` (refused outside test mode). It sends the buyer to
  `/pay/sandbox`, where the tester chooses "Pay successfully" or "Decline the payment". No provider account
  is needed and no money moves; a real provider's test mode stays the recommended option when one is connected.
- **Events on demand.** `sandbox-event` (edge function), `POST /v1/sandbox/events` (scope `subscribers:write`),
  the MCP tool `paycraft_sandbox_event` and the dashboard's Sandbox screen fire `purchase`, `renew`, `trial_end`,
  `payment_failed`, `cancel`, `expire`, `refund`, `dispute` and `dispute_won` at a test subscriber. Each goes
  through the handlers provider webhooks use (`_shared/sandbox.ts` decides the fields), recorded as provider
  `sandbox`, mode `test`.
- **Refund and dispute alerts now reach the owner (migration 264).** `tenant_alerts` refused the kinds
  `refund`, `chargeback` and `high_value_abandon`, so those alerts were built and silently dropped for every
  provider. Found by firing a sandbox dispute.
- **A clock you can move.** `advance` with `days` moves a sandbox subscriber's dates back by that long and
  applies what came due, in order: a trial converts (or ends, if cancelled), each period that ran out renews,
  a plan set not to renew ends. A timed pass lapses by its date.
- **Reset (migration 265).** `reset` removes every sandbox subscriber, entitlement, unit entry and attempt of
  one app (`sandbox_reset`). Server key or dashboard only; a publishable key is refused.
- It proves an app's integration with PayCraft, not a provider's own behaviour. Not yet built: the native
  SDK's sandbox switch.

### Plan change reports what Stripe charged
- `POST /v1/subscribers/change-plan` (and `subscription-change`) adds `charge_status` on Stripe: `paid` with
  `charged { amount_minor, currency, receipt_url }`, `none` (a smaller plan: credit, nothing taken) or `unpaid`
  (invoice open or payment failed). Razorpay changes at the end of the period and adds nothing. Existing fields unchanged.

### Definer functions closed to the public key (migration 263)
- `rotate_api_key`, `billing_canary_webhook_verdicts`, `tenant_api_key_verify` and the internal `entitlement_*` helpers
  are service-role only. `tenant_revenue_metrics` and `tenant_providers_mode_readiness` require a member of the app.

### Codes on the hosted checkout page, Razorpay plan discounts (migration 262)
- The hosted checkout page has a discount code field. **Apply** asks `checkout-initiate` (`coupon_check: true`, starts
  nothing) what the code gives and the page shows the price the buyer will pay; a refused code shows the server's sentence.
- A code on a Razorpay plan with no Razorpay offer (`_shared/coupon-code.ts#razorpayPlanCode`): `once` charges the first
  period up front at the discounted price and starts the plan's billing one period later (recorded as a paid period,
  not a trial); `forever` subscribes the buyer to a discounted copy of the plan, made once and remembered on the coupon.
  `repeating`, and `once` on a plan with a trial, are still refused with `coupon_not_supported`.
- Coupons page: the redemption count opens who used the code (`coupon_redemptions`).

### Credit packs: partial refunds and disputes (migration 261)
- A partial refund takes back its share of a pack's units (rounded down, cumulative); a dispute holds the units still
  credited and a dispute won returns them (`entitlement_balance_reverse`, `entitlement_balance_dispute_won`).
- Stripe endpoints are created with refund, dispute and expired-checkout events (`lib/stripe-webhook-events.ts`);
  Providers ▸ Stripe ▸ Test webhook adds the ones an existing endpoint lacks.

### Store sync
- App Store Connect tokens are signed with Web Crypto (the Cloudflare runtime rejected jose's Node path).
- A product write through the API / MCP syncs to every connected provider in the same call; a sync that outlives 45 s
  answers `status: "syncing"` (202 on the sync route) and keeps running.
- An existing App Store subscription is adopted from any subscription group of the app. A store that is on but has no
  bundle id / package name is a failure with what to add, not a skip.
- A Razorpay subscription is no longer recorded with a seconds-long trial.

### Coupon codes at checkout (migration 260)
- `checkout-initiate` takes `coupon_code` (Stripe and Razorpay, one-time and plans), checked on the server. An unusable
  code is refused with 422 `coupon_invalid` / `coupon_expired` / `coupon_exhausted` / `coupon_not_for_product` /
  `coupon_not_supported` / `coupon_amount_too_low` / `coupon_with_offer`, or 409 `coupon_already_used` /
  `coupon_already_subscribed` — never a silent full-price checkout.
- A 100% code is granted by PayCraft with no payment, once per buyer per code: units to the balance ledger
  (reason `purchase`, provider `coupon`, mode-aware), access as an entitlement; a plan is comped for one period
  (`once`), its months (`repeating`) or for good (`forever`) and does not renew. Answer: `{ granted: true, url: return_url }`.
- Redemptions are recorded once per purchase in `coupon_redemptions`; `times_redeemed` counts live ones only.
- `POST /v1/coupons` and MCP `paycraft_create_coupon` (scope `products:write`).

- **Security: crediting a balance is service-role only** — `entitlement_balance_grant` and `entitlement_balance_ad_reward` had been revoked from `anon`/`authenticated` but not from PUBLIC, so anyone holding an app's publishable key could credit any balance. Both, and `entitlement_balance_of_tenant`, are now callable by the service role only (migration 259).
- **Consumable balances: test and live kept apart** — ledger rows carry `mode`. A test-mode pack purchase (Stripe, Razorpay, Cashfree) credits a test row that a live reader never sees; before, a test buy minted the same balance as a real one. A test caller (a debug build) still sees live rows, since store purchases are recorded live, but what it spends is a test row.
- **A server path for balances** — `GET /v1/balances?email=&mode=` (scope `balances:read`) and `POST /v1/balances/claim {email, sku, idempotency_key, quantity?, mode?}` (scope `balances:write`): an app's server reads a buyer's balance by email and moves units into its own ledger exactly once per key (a repeat answers `claimed: 0, duplicate: true`).
- **A refunded pack gives its units back** — a full refund on Stripe (`charge.refunded`) or Razorpay (`refund.processed`) writes a negative `refund` row mirroring the purchase. If the units were already spent or claimed the balance goes negative, which is the app's signal to claw them back.
- **Fixed: product saves dropped `grant_sku` and the earn/ad-reward caps** — `grant_sku`, `daily_earn_cap`, `ad_reward_quantity` and `daily_ad_reward_cap` were accepted by the API and never written, so packs meant to share one currency each credited their own sku.
- **One page, one choice** — the hosted checkout now takes the payment on its own page: after "Pay" the UPI QR (or Razorpay, already on the method the buyer picked) opens in place of the form, with no navigation to `/pay/razorpay/{id}` (`GET /pay/razorpay/{id}/options`). Inside the Razorpay option the buyer picks Cards, Netbanking or Wallets here; `checkout-initiate` takes `method` and Razorpay opens restricted to it with email and phone prefilled (migration 258). "Use another method" on the UPI screen now offers every method, not UPI again. A test-mode QR says a real UPI app cannot pay it.
- **Fixed: test and live grants are kept apart** — a pass only stacks on a window of its own mode, and a test event no longer takes over a subscription row that is live and still running.
- **Fixed: a timed pass was recorded as a 100-year, renewing entitlement** — the subscription row got the pass's real window, but the canonical entitlement record was handed the far-future period a one-time webhook stamps, with `will_renew` true. Every one-time purchase now records `will_renew: false`, a timed pass records its own window, and a redelivery of the same payment keeps the window it was first granted instead of adding the hours again.
- **Fixed: a pass bought on top of a live subscription replaced it** — the subscription row lost its provider id, so the next renewal found nothing to extend. The row now stays the subscription's; only its end moves out by the pass.
- **Fixed: Razorpay webhooks that existed were never repaired, and a re-check could duplicate them** — `POST /v1/providers/razorpay/webhook` (MCP `paycraft_razorpay_webhook_ensure`) creates the webhook when missing, repairs one that is inactive or missing events, recognises webhooks registered on the project's `*.supabase.co` host, and removes duplicates. The shared test account's webhook was inactive, so no test-mode Razorpay payment had unlocked anything.
- **Fixed: "Cancel and return" on the hosted checkout now adds `paycraft_checkout=cancel`** to the return address, as a cancelled provider checkout does.
- **The app's website on file, and a redirect that always has somewhere to go** — `tenants.site_url` (migration 257), set with `PATCH /v1/tenant {site_url}` or the MCP tool `paycraft_set_site_url`, served by `/config`. After a paid hosted checkout the buyer is returned to that site by itself when the checkout link carried no `return_url`, and a `return_url` on that site is followed without a click. An app still on PayCraft's default legal pages no longer counts PayCraft's own host as its site.
- **One look and plain wording for every payment page** — the UPI page, the Razorpay hand-off page, the result page and the dead ends share one card layout (`app/pay/shell.tsx`); the mobile-number field sits inside the UPI option; errors clear as soon as the buyer edits a field.
- **UPI shows its QR at once** — choosing UPI no longer opens Razorpay Checkout's one-row list. The hosted checkout asks for the buyer's mobile number, and the pay page (`/pay/razorpay/{id}`) starts the UPI payment itself, draws the QR (on a phone: a button that opens the UPI app), watches Razorpay for the result and moves on by itself. Works for one-time orders and for subscriptions (UPI AutoPay mandate). "Pay another way" opens Razorpay Checkout as before, and so does any case the page cannot handle (no amount on file, Razorpay refuses). Migration 256 stores the amount and phone the page needs.
- **Back to the app without a click** — after a paid hosted checkout the result page sends the buyer on to `return_url` by itself when that address is on the app's own site (the host of its paywall's terms or privacy page, or a subdomain). Any other address stays a link the buyer presses.
- **Fixed: product saves ignored the trial switch, and had lost their ownership check** — migration 247 re-created `tenant_products_upsert` without 171's guard and full column list, so any signed-in dashboard user could write a product into any app, and `trial_enabled`, `trial_per_platform`, pricing mode, global price and discount were reported "updated" while the row kept its old value. Migration 255 restores the guarded wrapper and the full-column core, with `access_duration_hours` added to the core.
- **Put a product on the paywall in one call** — `POST /v1/paywall/packages {sku, publish?}` and the MCP tool `paycraft_paywall_add_product` add a card for a product to the draft paywall tree (a copy of the last card, with the product's own name and note in every locale). `publish: true` also publishes, unless the draft held other unpublished changes. Until now a new product was sellable and invisible until someone edited the tree by hand.
- **The hosted checkout shows in the funnel** — `/pay/checkout` and its result page record `paycraft_paywall_view`, `paycraft_provider_view`, `paycraft_provider_select`, `paycraft_checkout_start` and `paycraft_checkout_return` (platform `web`, trigger `hosted_checkout`). No email is sent; the buyer is counted by a random id the browser keeps.
- **Readiness says whether Google Play notifications arrive** — `stores.google_play.notifications` in store readiness is `received: false` with the steps to switch them on until the first notification (a Play Console test notification counts) reaches PayCraft for that app (migration 253). Play has no API for this setting, so "connected and every product active" used to read as ready while refunds and renewals never arrived.
- **Web SDK: `paymentOptions()` returns the server's list** — UPI as its own option and every provider the app has, as `/config` sends them, for the currency it priced; `checkoutUrlWith(sku, currency, "upi")` opens the UPI checkout. Another currency, or an older backend, still gets the built-in Stripe/Razorpay answer. Core web bundle cap raised to 159,800 B (was 158,500).
- **Timed passes (day pass).** A one-time product with `access_duration_hours` unlocks premium for that long; buying
  another before it lapses extends the window. Works on every lane: the web PSPs (migration 247), UPI-direct
  (migration 250) and — new — Google Play and the App Store. The stores carry no expiry on a one-time purchase, so the
  server sets it (`_shared/one-time-grant.ts`) from `register-play-purchase` (`product_type: "inapp"`),
  `register-appstore` (a consumable / non-consumable transaction) and, as a backstop, the store notifications; a store
  refund ends the access. A coin pack still credits a balance and is refused by the register endpoints
  (`not_a_premium_product`). Dashboard: a "Timed pass" tab on the product form; a timed pass is created as a
  CONSUMABLE on the App Store so it can be bought again. SDK 3.2.0: `BillingPlan.accessDurationHours` /
  `isRepurchasable`, a timed pass is consumed when finished, and Play registrations send `product_type`.
  Verified on a physical device against Google Play (buy, grant, refund, re-buy). That run fixed two bugs: the
  Android client finished one purchase twice at once and Play failed one consume (finishing is now serialized, and
  "already consumed" counts as done); and a refunded one-time purchase never revoked access, because the Play
  webhook matched voided `productType` 0 instead of 2. A Play `ONE_TIME_PRODUCT_CANCELED` now revokes a pass too.

- **Hosted checkout page, and UPI as its own way to pay.** Any app can send a buyer to
  `/pay/checkout?key=pk_…&sku=…[&email=…][&return_url=https://…]` on the PayCraft dashboard host. The page shows the
  plan, its price in the buyer's currency (country from the host's IP-geo header, or `&country=`), and every way
  that app can take the payment there, best first: UPI, cards, netbanking, wallets, international cards. The buyer
  picks one, pays on the provider's page and lands on `/pay/checkout/done`, which links back to the app.
  The options come from one capability registry (`_shared/payment-options.ts`) that `/config` now applies per
  product (`products[].payment_options`, plus `app_name`) — adding a provider is one registry entry. `upi` is a
  first-class option processed by Razorpay: `checkout-initiate` accepts `provider: "upi"` for an INR subscription
  and PayCraft's pay page opens Razorpay Checkout showing UPI only (migration 251).
  One-time products (a lifetime unlock, a timed pass, a coin pack) can now be bought through Razorpay and UPI
  too: `checkout-initiate` creates a Razorpay order paid on the same pay page (migration 252), and
  `razorpay-webhook` grants premium for a one-time access product on `payment.captured` — before this a
  lifetime plan or day pass bought through a Razorpay link charged the buyer and unlocked nothing.
  The page shows each provider's logo and card-network marks; every product page in the dashboard has a
  copyable checkout link; the web SDK gains `hostedCheckoutUrl(sku, returnUrl)`.

- **Web abandon recovery.** A signed-in web buyer who leaves checkout without paying now gets one AI-personalised
  win-back email (with a dedicated-coupon discount that deep-links straight back into checkout), and the owner gets an
  immediate dollar-weighted "high-value abandon" alert. The buyer email is generated through the MBS AI router (with a
  deterministic fallback so a missing model never skips a buyer), sent from the tenant's verified sender or PayCraft's
  shared sender, and honours a per-buyer frequency cap + an unsubscribe link. The loop closes itself: when the buyer
  subscribes, the recovery is stamped recovered with its revenue, surfaced in the dashboard's recovery funnel. Off by
  default per app (Settings ▸ Abandon recovery). Server + dashboard only — no SDK/app change (the web SDK already
  carries the offer into checkout). Migration 246; `attempt-recover` edge function on the existing stitch tick.

## 3.1.1

- **Android: PayCraft works in apps with a domain-specific network security config.** The Android HTTP engine is now
  OkHttp instead of Ktor CIO. CIO checks the server certificate with the hostname-less `checkServerTrusted(chain,
  authType)`, which Android refuses ("Domain specific configurations require that hostname aware
  checkServerTrusted…") as soon as the app's `network_security_config.xml` declares any `<domain-config>` — for
  example one allowing cleartext to a local backend. In such apps every PayCraft call (device registration, premium
  checks, config) failed since 3.0. OkHttp verifies with the hostname, honours the app's config, and keeps the
  WebSockets Realtime needs. No API change. Test: `AndroidHttpEngineTest`.

## 3.1.0

- **The SDK reports its version.** Every request carries `x-paycraft-sdk: 3.1.0` (edge functions through
  `PayCraftContract.headers`, PostgREST RPCs through the Supabase client's default request); the server stores it once
  per device (`registered_devices.sdk_version`) so an owner can see which installs would be refused before enforcing.
  It is informational only and never decides enforcement. The value is generated from `paycraft.version`
  (`PayCraftSdkVersion.VALUE`), so it cannot disagree with the published artifact.
- **In-app cancel and change plan.** `PayCraft.cancelSubscription()` and `PayCraft.changePlan(sku)` (also on
  `PayCraftRepository`) call `subscription-cancel` / `subscription-change` with the device token and return
  `SubscriptionActionResult` (`Done`, `IdentityNotVerified`, `ManageInStore`, `Failed`). `PayCraftPlanSection` shows
  "Change plan" and "Cancel plan" (with a confirmation) for Stripe and Razorpay subscriptions in its Rows, Card and Hero
  styles; store subscriptions keep "Manage".
- **`IdentityNotVerified`.** When the app's `identity_enforcement` is `enforce` and this device is not signed in as
  the subscriber, the server answers 403 `identity_not_verified`; the SDK returns `IdentityNotVerified(manageUrl)`,
  sets `PayCraft.identityNotVerified` (cleared by a verified sign-in) and the plan section shows "Sign in to manage".
- **Win-back offers under enforce.** KMP checkouts send the stored device token as `deviceToken` to
  `checkout-initiate`, so a win-back offer is honoured for a verified buyer; otherwise the existing 409
  `offer_not_usable` → full-price retry applies.
- **`has_active_subscription` is still asked** for the paywall's "already subscribed → never charge twice" guard (a
  buyer who is not signed in); under `enforce` the server answers false to anonymous callers.
- **Deprecated:** `PayCraftService.cancelSubscription(provider, subscriptionId)` (a server no-op since 238); the
  SDK's own PSP cancel (`EntitlementRepository.manageSubscription`) now uses `subscription-cancel`.
- **Web: `identity_not_verified` error code.** A refused unverified device now rejects with its own code instead of
  `http_403`; every other code is unchanged.
- **Web: cancel and change plan.** `paycraft-web-ui` exports `cancelSubscription(pc)` and `changePlan(pc, sku)`; the
  core SDK gains the `devicePost` transport. The web also sends `x-paycraft-sdk`.
- **Web: win-back offers under enforce.** A signed-in browser sends its device token as `deviceToken` on
  checkout-initiate, so an app that enforces verified sign-in still applies the buyer's win-back offer.
- **Web core budget 158,500 B** (was 157,500; owner decision 2026-12-08) — 3.0.19/3.0.20 had already crossed the old
  budget by 674 B, the version header added 147 B and these web changes 136 B (`infra/web-bundle-size.sh`).

- **Settings ▸ Security and `/v1/security` (242).** Owners choose how PayCraft treats devices whose sign-in the
  app has not verified: Off, Warn (default — same answers, each would-be refusal counted) or Enforce, optionally
  from a date. The card shows would-refuse counts per surface for 7 and 30 days and active installs by SDK
  version before the switch; enforcing over real traffic asks for confirmation. Management API scopes
  `security:read` / `security:write`, MCP `paycraft_security` / `paycraft_security_set`, and `GET /v1/readiness`
  now reports `identity_enforcement`. Tests: `supabase/tests/242_security_scopes_test.sql`,
  `dashboard/__tests__/api/security-routes.test.ts`, `dashboard/tests/security-card.spec.ts`.
- **Per-app identity enforcement: `off` / `warn` / `enforce`, default `warn` (239, 240).** A device registered with
  only an email (`identity_verified = false`) still gets today's answers under `off` and `warn`; `warn` also records
  one `identity.would_refuse` audit row per device, surface and UTC day. Under `enforce` (or `warn` with a passed
  `enforce_after`) the same device gets no premium (`is_premium` / `check_premium_with_device` / `entitlement_owns`
  false, no bound email), no device list, no device sign-out/revoke/transfer (`reason: identity_not_verified`), no
  `hosted_invoice_url`, and balance/allowance calls raise 42501. `has_active_subscription` and `get_entitlements`
  answer false / empty for publishable-key callers of an enforcing app. Signatures and grants are unchanged.
  `registered_devices.sdk_version` records the `x-paycraft-sdk` header. Owners switch with
  `tenant_identity_enforcement_save` (owner/admin, 42501 otherwise). Production SQL runs through `scripts/prod-sql.sh`.
  Tests: `supabase/tests/239_identity_enforcement_test.sql`, `supabase/tests/240_identity_gate_rpcs_test.sql`
  Audit fixes (241): a subject-less unverified device now reaches the gate in the balance resolver (42501 under
  enforce, a warn row under warn); `entitlement_owns`, `entitlement_balance_get(token)` and
  `entitlement_subject_of_verified_token` are VOLATILE so PostgREST no longer runs them read-only and drops warn rows;
  the `sdk_version` trigger pins its `search_path`. Test: `supabase/tests/241_identity_gate_audit_fixes_test.sql`.
  Edge functions `winback`, `ad-reward`, `attribution-ids`, `events` and `checkout-initiate` follow the same switch
  through `_shared/device-caller.ts` (403 `identity_not_verified` under enforce; `events` keeps the rows and drops
  `user_ref`; `checkout-initiate` takes an optional `deviceToken` and answers `409 offer_not_usable` for an offer the
  device cannot prove is its buyer's). Test: `supabase/functions/__tests__/device-caller.test.ts`.
- **`cancel_subscription` no longer pretends, and `get_subscription` no longer hands out provider ids (238).** The
  SDK's `manageSubscription` for a Stripe / Razorpay subscription called `cancel_subscription`, which only flagged
  PayCraft's own row — the provider kept billing while the app said "cancelled" — and took no device token, so anyone
  with an app's publishable key and a subscription id could flag someone else's plan. It now changes nothing and
  answers `false` (the "not accepted" answer stores already got). Real cancels go through `subscription-cancel`
  (verified device) or `POST /v1/subscribers/cancel` (server key); the next SDK release moves `manageSubscription`
  onto them. `get_subscription` returns the same rows without `provider_customer_id`, `provider_subscription_id`,
  `tenant_id` and `subject_id` — neither SDK reads them. Test: `supabase/tests/238_cancel_rpc_truthful_get_subscription_narrow_test.sql`
  (red before, green after).
- **An app's server can change or cancel a subscriber's plan (237).** New scope `subscribers:write` and two
  Management API endpoints: `POST /v1/subscribers/change-plan` `{ email, plan, mode? }` and
  `POST /v1/subscribers/cancel` `{ email, mode? }` (mode `live` by default). The subscriber is found by email in the
  key's app (`subscription_server_caller`); the provider work is the same as the device path — Stripe: plan swapped
  now with the prorated difference invoiced; Razorpay: at the end of the cycle; cancel: at period end. The edge
  functions `subscription-change` / `subscription-cancel` also accept `Authorization: Bearer pcsk_…` directly and
  re-verify the key and scope themselves. For apps without verified sign-in (which 235 stopped from changing plans
  on the device), e.g. SoReelX self-serve switching. Tests: `supabase/tests/237_subscribers_write_server_caller_test.sql`,
  `__tests__/mutation-caller.test.ts`, `dashboard/__tests__/api/subscriber-mutation-routes.test.ts`.
- **Security: changing or cancelling a subscription now needs a verified device (235), and sign-in can no longer
  hand out another device's token (236).** Anyone holding an app's publishable key (it ships in every app) could
  register a device for a subscriber's email and, with that token, cancel their plan or switch it
  (`subscription-cancel` / `subscription-change` trusted the email match; reported by the SoReelX integration
  2026-12-07, test mode, nothing charged). Both functions now resolve the caller through
  `subscription_mutation_caller`, which answers **403 `identity_not_verified`** for a device that never proved its
  identity (unknown token / key stays 401). Reading your plan (`allowance_status`) is unchanged. Apps without
  verified sign-in change plans from their server instead. Separately, `register_device` reused an existing token
  when email + device name + platform matched — values the device-limit answer itself lists — which gave a caller
  the victim's LIVE (even verified) token; reuse now also requires the device's own random `device_id`, so any
  other caller gets a fresh, unverified token. Tests: `supabase/tests/235_subscription_mutation_verified_test.sql`,
  `236_register_device_reuse_device_id_test.sql` (red before, green after), `__tests__/mutation-caller.test.ts`.
- **(3.0.20) Stripe checkout opens on iOS again.** Tapping Stripe from the paywall on iOS closed the sheet and did
  nothing — no browser, no error, no attempt recorded — because the SDK called the deprecated
  `UIApplication.openURL(_:)`, which current iOS refuses ("BUG IN CLIENT OF UIKIT … Force returning false"). The SDK
  now calls `open(_:options:completionHandler:)` on the main thread and READS the answer: a refused open shows
  "Couldn't open the payment page" and records a failed attempt under its own error class (`url_open` /
  `os_refused`), so a silent no-op can no longer look like a launched checkout. Every browser-bound link (checkout,
  Manage subscription, support mail) reports the same way on every platform; `PayCraftPlatform.openUrl` gains an
  optional result callback. The event queue is also flushed the moment a browser hand-off begins: iOS suspends the
  app before the 5-second flush timer fires, so a `checkout_start` emitted right before a payment link opened was
  lost — which is why even a working Stripe checkout left no attempt behind. Reproduced on Reels Downloader
  2026-12-04 (zero Stripe attempts since late November). **Server (`events` function):** a payment-link checkout
  now has an attempt row like any other — `paycraft_checkout_start` for a web provider opens it (`started`, the
  device as the buyer until the account is known), and `paycraft_purchase_fail` closes it `failed` under the SDK's
  own class, so a refused open reads `url_open` / `os_refused` in `paycraft_attempts`. Until now only
  checkout-initiate (Razorpay) and the stores opened rows, so Stripe link checkouts never appeared at all.
  **Sample app (iOS):** launch arguments `paycraft_api_key` (boot against the real control plane),
  `paycraft_locale` (storefront) and `paycraft_break_links=1` (links the OS refuses, to see the error path); its
  Mock products now carry a web `store_binding` and links for both modes, like a real `/config`.
- **(3.0.20) iOS simulator and sideloaded debug builds are test mode again.** The build-kind check read the App
  Store receipt *path* (which the system always answers) as a receipt, so a simulator build with no receipt file
  resolved as an App Store build: live mode, live key, live payment links, `mode=live` events. The receipt now has
  to exist. TestFlight (sandbox receipt) and App Store builds are unchanged.
- **(3.0.20) Razorpay from "Choose how to pay" works, and the sheet offers only providers that can charge you.**
  Picking Razorpay from the provider sheet always failed with "Couldn't start checkout with that provider": a
  Razorpay subscription has no reusable link by design, and the sheet's path was link-only. A picked provider with
  no static link now takes the same server-minted checkout the primary binding takes (`checkout-initiate`, the
  buyer's typed email, else the known account email, else a prompt for one) and shows the server's refusal as
  written. The sheet hides a provider with neither a payment link nor a Stripe price / Razorpay plan in the
  buyer's currency — Razorpay plans exist in INR only, so a US buyer sees Stripe alone (no sheet, AutoSkipWhenSingle)
  and an Indian buyer sees Stripe and Razorpay. `ProductDto` now carries the per-currency price / plan id maps
  `/config` already served. A `store_binding` names the routing METHOD (`stripe_card`) while links are keyed by
  PROVIDER (`stripe`); the primary path looked the method up as a provider, found no links, and sent a plan that
  had a payment link to the server lane (found with the sample app). It now resolves the method to its provider.
  Android digital purchases are unchanged: never a sheet, always Play Billing.
- **(3.0.20) A plan the paywall can't show is flagged (migration 234).** Reels Downloader's weekly plan was active
  and synced to Stripe, Razorpay and Google Play, yet no paywall showed it: the product had no package in the
  default offering, and the published tree had no `$rc_weekly` card. New subscription / lifetime products are now
  packaged at insert (and the rows created since migration 151 are backfilled), and `tenant_paywall_coverage`
  lists active products the PUBLISHED tree has no package card for. It is reported in `/api/v1/readiness`
  (`paywall_gaps`), as a banner on the Paywall page ("pro-weekly is sellable but not on your paywall"), and in the
  product-create response — the form says so before leaving. The product form can now create weekly plans.
  Tests: `supabase/tests/234_paywall_coverage_test.sql`, `__tests__/lib/paywall-coverage.test.ts`.

- **Every paywall event says which release it came from.** Each event now carries the app's version name
  (`app_version`), build number (`app_build`) and OS version (`os_version`). Your app's analytics get them as
  event params, and PayCraft's dashboard uses them to compare releases side by side. Android and iOS read them
  from the app, so you set nothing. Desktop and web report no version unless you pass one:
  `PayCraft.initialize(apiKey, appVersion = "2.4.1")`. None of these values can identify a person.
- **Four more buyer moments are reported:** `paycraft_restore_result` (the restore found a purchase, found none,
  or failed: `found` / `not_found` / `failed`), `paycraft_sign_in_fail` (a Google or Apple sign-in was cancelled,
  rejected, hit a network error, or isn't set up for the app), `paycraft_device_transfer` (moving the subscription
  to this device at the device limit worked or failed) and `paycraft_offer_decline` (the buyer tapped "No thanks"
  on the win-back offer). Each one is reported once per occurrence, to your listener and to the dashboard.
  **Binary change:** `PayCraftEvent`'s constructor gains three trailing optional parameters, and
  `PayCraft.initialize` gains a trailing optional `appVersion`. Source that compiled before still compiles;
  recompile code built against the previous version.

- **Release alerts + Telegram (migration 224).** Three new owner alerts, checked every 5 minutes on live events:
  `release_regression` (the newest app version, once 30+ devices saw the paywall, converts at under half the previous
  version or its sign-in fail share doubled — once per version), `sign_in_failing` (5+ sign-in failures and over 30%
  failing in the last hour) and `paywall_silent` (no paywall views in the last hour when the same hour averaged 5+
  over the past week). Each has a toggle (on by default). Alerts can now also go to Telegram: Settings ▸ Alert channels
  takes a bot token (stored encrypted, never shown again) and a chat id, with a Send test; messages name the app,
  carry the numbers and link to the Live page.
- **Release analytics on the server (migration 223).** `paywall_events` stores `app_version` (≤ 40), `app_build`
  (≥ 0) and `os_version` (≤ 20), sent per event or per batch; an invalid value is dropped, never a refused event.
  Two RPCs for the dashboard's Live page — `paywall_live_minutes` (per-minute events and devices by name and version)
  and `paywall_version_compare` (funnel, sign-in, restore and device-limit devices per version) — callable by a
  tenant's admins for that tenant only. `paywall_events` joins the Realtime publication (RLS keeps each tenant to its
  own rows). The paycraft-edge Worker now sets `x-paycraft-country` from Cloudflare's country and drops any copy the
  client sent; the functions read it before every other geo header, so events get a server country again.
- **A signed-in buyer at the device limit picks a device to remove.** A sign-in that was already verified
  (the app's own sign-in, or PayCraft's) and then hit the device limit showed the "Verify ownership here" sheet,
  asking the buyer to sign in again. It now goes straight to the confirmation that lists the subscription's
  devices, so the buyer removes one and this device takes its place.
- **Signing in again with the same account answers.** On Restore, signing in with the account the app was
  already signed in to did nothing: PayCraft only reacted when the signed-in user changed, so it re-used a cached
  status and the screen never showed a result. A new sign-in now re-registers the device and re-checks the
  subscription for the same account too. `ConsumerAuth` gains `signIns` (default empty), which the
  kmp-supabase-auth adapter feeds from the app's new sessions.
- **kmp-supabase-auth 0.3.7.** Apps whose Supabase sits behind a proxy can send buyer sign-in through it:
  `kmpSupabaseAuthInstall(config) { authUrl("https://<your-proxy>/auth/v1") }`. Without it the ID-token exchange
  goes to the project directly, and an app that ships no Supabase key fails with
  `401 "No API key found in request"`.
- **Buyers sign in through your app's own Supabase.** `PayCraft.useConsumerAuth(client)` (with a
  `KmpSupabaseAuthClient` from kmp-supabase-auth) links whoever is signed in to the app — no second PayCraft
  sign-in. The device is registered, then `identity-verify` checks the app's Supabase token against the app's
  issuer (recorded once per app — migration 219's `tenant_set_auth_issuer`, service role only); a refused token
  rolls the link back, and signing out of the app signs out of PayCraft. The restore / device-limit / link screens
  sign in the same way. Web: `PayCraftWeb.signInWithSession(accessToken)`. Adds a dependency on
  `io.github.mobilebytelabs:cmp-supabase-auth` 0.3.6.
- **Win-back offers reach Android.** The exit survey sent the plan's id where `winback` looks products up by SKU,
  so the Google Play offer came back empty; it now sends the SKU (and the server accepts either, for apps already
  shipped).
- **An A/B variant can choose the pre-selected plan.** A variant's `default_sku` (migration 221; set per variant in
  Paywall ▸ Experiments) opens the paywall on that plan, ahead of `popular_plan_sku` and the workflow's
  `is_selected_by_default`; a plan the variant doesn't sell is ignored. **Binary change:**
  `ExperimentVariantDto` and `ExperimentAssignment` gained a `defaultSku` constructor parameter (source-compatible;
  code compiled against the old constructors must be rebuilt) — release as a minor version.

- **Web prices are region-specific by default.** `PayCraftWeb` on PayCraft Cloud now looks up the visitor's
  country once per page (new dashboard route `GET /api/geo`, the edge's IP-geo header, CORS `*`) before the first
  `/config`, so a site that never calls `setCountry` still quotes its visitor's currency — before, a browser in India
  saying `en-GB` was priced in pounds, because Supabase's edge strips `cf-ipcountry` and `/config` only saw the
  language. `setCountry` still wins (and `setCountry(null)` turns the lookup off); a failed lookup never blocks
  `/config`; self-hosted backends skip it.
- **A missing key no longer crashes the app.** `PayCraft.initialize` (and so `payCraft(...)`, whose binder starts
  with Koin) used to throw on any non-`pk_` key — a release build whose live key was never injected crashed in
  `Application.onCreate` on every launch. A blank or non-publishable key now logs an error and boots unconfigured
  (Free, no backend calls); only an `sk_` secret key still throws. Debug builds running on `testApiKey` log when the
  live key is unusable. Add a release-build check for the key (see `client-skills/paycraft-setup.md`).
- **Monthly allowance + credits on the web.** `cmp-paycraft-web-ui` gains `allowance(pc, sku)` (free uses left
  this month, when it resets, whether the buyer is Pro), `spendAllowance(pc, sku, idempotencyKey)` (`"allowance"`
  / `"credit"` / `"pro"` / `"refused"`; a retried key never double-charges) and `creditBalance(pc, sku)`, over
  migration 189's RPCs. The core `PayCraftWeb` only adds `deviceCall`, the signed-in door to those RPCs, and still
  fits its 150 KB budget (shared RPC and promise helpers paid for it).
- **Razorpay webhooks for shared accounts.** One org Razorpay account attached to several apps registers a single
  tenant-less webhook; `razorpay-webhook` now takes the app from `notes.paycraft_tenant_id` (or a Payment Link's
  product) and still verifies the signature with that app's secret. Before this no Razorpay delivery reached a
  multi-app account.

## 3.0.2

- **Paywall analytics.** One event catalog for every SDK (`PayCraftEventName`: paywall view, plan / provider select,
  checkout start / return, purchase success / fail, sign-in, device limit, step abandon, survey, offer) — GA4-valid
  names and params, no personal data (`infra/event-pii-check.sh`). Apps forward them with
  `PayCraft.analyticsListener`, sites with `PayCraftWeb.onEvent`; PayCraft stores its own funnel (`events` function,
  `paywall_events`, migration 180) and the dashboard's Analytics page shows it by step, country and provider.
- **Exit survey + win-back.** A buyer who closes the paywall or leaves checkout is asked why (in place of the paywall
  on mobile, a dialog on the web), at most once per `survey_cap_days`; the tenant maps each reason to a discount, a
  message or nothing on dashboard ▸ Paywall ▸ Exit survey (migrations 181, 183). A claimed discount is applied on
  Stripe, Razorpay, Google Play (the coupon's offer id) and the App Store (a server-signed promotional offer).
- **Web SDK split.** The checkout page and the survey moved to `cmp-paycraft-web-ui` (≤ 20 KB, imported lazily:
  `mountCheckout(pc, el, sku, opts)`, `showExitSurvey(pc, step, sku)`), so `cmp-paycraft-web` stays ≤ 150 KB for
  every page. New `PayCraftWeb` members: `checkoutEvent`, `surveyConfig`, `surveyShown`, `answerSurvey`, `claimOffer`,
  `activeOffer`; `WebPaymentOption` carries `methodList`, `cardBrands`, `note`.
- **Google Analytics on the dashboard.** Connect a GA4 property by adding PayCraft's service account as a Viewer
  (migration 184); Analytics shows its users, sessions and PayCraft events by country, marking rows Google withholds.

## 3.0.0

- **One subscription, up to N devices** (server migration 178, per-app `tenants.max_active_devices`, default 1):
  at the limit a new sign-in lists the active devices and the buyer signs one out; a manage-devices screen
  (`PayCraftManageDevices`, `PayCraftWeb.devices()` / `signOutDevice`) lists and signs out devices any time.
- **Web checkout follows the tenant's data**: region → currency (`resolved_price`) → the provider `/config`
  bound for that currency (`store_binding`, `stripe_card` = Stripe); a Stripe product without a payment link
  opens a per-customer **Stripe Checkout Session** via `checkout-initiate` (`provider: "stripe"`).

- **Core split: `cmp-paycraft-core` holds all PayCraft logic; `cmp-paycraft` is the Compose layer over it.** Config,
  region pricing, identity, entitlement, device registration and checkout routing build on android, ios, jvm, js
  and wasmJs with no Compose. `cmp-paycraft` keeps its coordinates and re-exports core (`api`), so apps upgrade with
  a version bump; package names are unchanged. See `MIGRATION_3.0.md`.
- **Breaking: `BillingBenefit` is Compose-free** — `BillingBenefit(icon: BenefitIcon, text: String)`; the UI maps the
  icon key to its vector and localises the built-in presets.
- **The paywall ViewModel binding moved to `PayCraftUiModule`**, which the paywall composables register on first use —
  no app change for `payCraft(...)` / `PayCraftModule` users.
- **`cmp-paycraft-web` now runs on core** through one shared wire contract (`PayCraftContract`): same endpoints,
  headers, `/config` model (region prices), device RPCs and checkout routing as the apps. Exported API, error codes and
  localStorage keys unchanged; `:cmp-paycraft-web:webBundleSize` fails the build above 150 KB.
- **Fix (JS): the device token is persisted** (a `js("…")` snippet referenced a renamed parameter, so it was never
  saved), and **the SDK no longer crashes on Node.js** (no `localStorage` there; an in-memory store is used).
- **Release:** `publish.yml` publishes `cmp-paycraft-core`, `cmp-paycraft` and `cmp-paycraft-navigation`; `release.yml`
  tests JS and assembles all four modules; `infra/release-coverage-check.sh`, `infra/api-split-diff.sh`,
  `infra/android-api-check.sh`, `infra/module-boundary-check.sh` and the web size/API gates guard the split.

## 2.5.x (unreleased changes folded into 3.0.0)

- **New `cmp-paycraft-web`: PayCraft for plain JavaScript websites.** An ES module with TypeScript types (no
  Compose, no Koin, no Supabase client) that a static site imports to sign the buyer in with a Google/Apple ID token
  (the same `identity-token` → `register_device` path as the app), check premium (`premium()`, and synchronous
  `isPremium()` / `isAdFree()` from a 6-hour cache so a page decides before loading any ad), read products and start
  checkout (Razorpay subscription or Stripe payment link). One subscription now unlocks app and website alike. Build:
  `./gradlew :cmp-paycraft-web:jsBrowserProductionLibraryDistribution`; see `cmp-paycraft-web/README.md`.
- **Browsers can call `config`, `identity-token` and `checkout-initiate`.** A shared `_shared/cors.ts` answers the
  preflight and adds CORS headers to every response, errors included (`checkout-initiate`'s old preflight rejected
  the `apikey` header the SDKs send).
- **Fix: buyer email in hosted-checkout links is URL-encoded.** Stripe `prefilled_email`, Paddle `customer_email`,
  LemonSqueezy `checkout[email]` and Flutterwave `customer[email]` appended the raw address, so `a+b@x.com` arrived
  as `a b@x.com` and the purchase was recorded against an email no account has. Links that already carry a query
  string now get `&` instead of a second `?`.
- **Requires compileSdk 37 (breaking for consumers on 36).** Compose Multiplatform 1.12.0 pulls androidx.compose
  1.12, whose AAR metadata refuses compileSdk < 37. targetSdk is unchanged (36). Same move as mbs/kmp-toolkit #172.
- **Store purchases restore with no login.** A Google Play / App Store subscription now comes back after a
  reinstall or on a new device automatically: held purchases are re-registered at launch and on foreground, an
  anonymous owner transfers to the new device, and premium is read from the reconciled store entitlement.
- **Optional Apple / Google sign-in carries a subscription across platforms — with zero consumer wiring.** The SDK
  signs the buyer in natively where a native API exists (Android Google via Credential Manager, iOS Apple) and in an
  in-app browser elsewhere (Android Custom Tab, iOS ASWebAuthenticationSession), then PayCraft's `identity-token`
  service verifies the provider's token. **No Supabase users are created** (no MAU cost). The app's sign-in client
  ids come from the PayCraft backend per app; `kmp-supabase-auth` is no longer a dependency.
- **SDK UI rebuilt from Stitch designs, host-themed.** Paywall (plan cards with selection, POPULAR, SAVE badge,
  per-period price, trial disclosure), a full-screen Restore with Google/Apple sign-in only (the typed-email path
  is removed — it was an unverified claim), the post-purchase link screen, device conflict, and the settings plan
  card / banners / strip. Restore is never offered to an entitled user.
- **Store test purchases are labelled.** A Play license-tester / StoreKit sandbox entitlement shows a `TEST` chip,
  and a renewal or expiry falling today reads "Renews today, 11:12 PM" — testers renew in minutes, so a bare date
  looked wrong. `SubscriptionStatus.isTest` is new (additive, defaults to false).

- **iOS no longer asks the app to supply StoreKit.** The StoreKit 2 shim is Swift by necessity —
  StoreKit 2 has no Objective-C surface, so Kotlin/Native cannot cinterop it — but it used to
  conform to a Kotlin-exported protocol, which forced `import <SharedFramework>`. That module name
  is chosen by the consumer, so the file could not ship inside the library: every app kept its own
  copy, wired it through a `storeKit2Bridge` parameter, and re-added both after each template sync.
  cappy's copy had drifted 91 lines from canonical, and was missing the retained `updatesTask` that
  keeps `Transaction.updates` alive — the sole delivery path for renewals, refunds and Ask-to-Buy
  approvals. The boundary is now inverted: `PayCraftStoreKitShim.swift` imports only
  Foundation/StoreKit/UIKit, exposes `@objc` value types, and is compiled by the SDK's own Gradle
  build into a static archive that cinterop EMBEDS in the published klib. `PayCraft.initialize(apiKey)`
  in commonMain is the entire iOS integration, exactly as it already was on Android.
  `StoreKit2Bridge`, `PayCraftStoreKit` and `paycraftStoreKit2BillingModule` are **removed** —
  breaking for any app that wired them, hence the minor bump.
- **`isAutoRenewing` now reports whether the next period will actually be billed.** It is resolved
  from `RenewalInfo.willAutoRenew` rather than `productType == .autoRenewable`, which stayed true
  after a cancellation and made the paywall promise a charge that was never coming.
- **A8 — the inbound path is a chain rung.** A0..A7 proved only the outbound direction: that the
  provider answers us, that the SKU reads back, that `/config` serves the right paywall. None of
  them proved the provider can reach US. Measured on production 2026-09-15 with every one of A0..A7
  satisfiable: Razorpay was posting 53 event types to a route that has never existed in git history,
  Stripe had auto-disabled its endpoint, and both functions ran `verify_jwt = true`. A8 registers the
  webhook, asserts the route is not 404, delivers a signed test event, asserts a forged signature is
  REJECTED, and reads back the row it should have written. Blocks `pending-webhook-roundtrip`
  (migration 119).

- **117 + 118 give onboarding a source of truth.** Progress previously lived in `useState<Step>` on
  one dashboard page, so a refresh erased it and nothing could resume a half-finished customer or
  app; no table in the schema matched `%onboard%`. `onboarding_customer_state` (C1..C3, keyed on
  `owner_user_id`) and `onboarding_app_state` (A0..A8, keyed on `tenant_id`) now record each step
  with the evidence that proves it, and a trigger REFUSES `status='passed'` when `evidence IS NULL`.
  That turns "no skip" from a convention a runtime is asked to honour into a constraint the database
  enforces against every writer. `blocked` carries a reason from a closed enum
  (`pending-provider-credential` · `pending-account-api-key` · `provider-api-unavailable` ·
  `pending-device-verify`); `awaiting-human-signin` is deliberately absent because the account key
  removes interactive sign-in, and re-adding it turns a canary red.

- **118 adds account-scoped API keys** (`account_api_keys`, hash-only) exchanged at
  `functions/v1/account-token` for a 15-minute JWT carrying `sub = owner_user_id`. Every existing
  RPC, RLS policy and `auth.uid()` guard keeps working unchanged — the alternative shapes both
  widened the surface migrations 105/107 swept: service_role bypasses RLS entirely, and a
  caller-supplied owner parameter is the exact anti-pattern that sweep removed. Only a SHA-256 hash
  is stored, and a `key_hash ~ '^[0-9a-f]{64}$'` CHECK makes a skipped hash impossible to persist.
  All refusal paths return one generic 401, so revocation cannot be distinguished from invalidity.

- **Both migrations REVOKE anon.** RLS already returned no rows, but the residual table grant is
  removed too — anon now gets `permission denied` outright rather than an empty filtered result.

- **Global sync reconciles instead of draining.** `GET /api/sync/drift` reads real provider state
  through five detectors, each drawn from a defect measured in production: a product unaddressable
  because it shares a `tenant_packages` row; a paywall never published (the SDK renders from
  `published_workflow` only, so cappy served bundled copy advertising "HD downloads"); a `rzp_test_`
  key in a LIVE slot; an `is_active` provider with zero payment links, which `/config` filters out
  entirely; and a served country with no price row. `POST /api/sync/all` drains behind a
  count-bearing confirmation that 409s when the drift set moved.

- **The onboarding wizard reads and writes the same rows** the commands do, so a customer resumes
  from either direction and a refresh no longer erases progress.

- **088** introduces the Offering → Package → Product model (`tenant_offerings`, `tenant_packages`)
  with RevenueCat-reserved role identifiers, plus a same-file backfill that maps every existing
  product to a role and RAISEs rather than leaving one unmapped. Role arms mirror the existing
  `tenant_products_interval_check` vocabulary (`month`/`quarter`/`semiannual`/`year`), not ISO-8601.
- **089** retires the 8× `tenant_products_upsert` copy-paste chain: `_tenant_products_upsert_core`
  owns the single column projection, the wrapper owns the auth guard and delegates. The core's
  EXECUTE is revoked from anon/authenticated — it is SECURITY DEFINER without an ownership guard.
- **090** locks D6: `is_entitlement_current` treats a NULL expiry as "does not expire", and the
  entitlement read path never joins `tenant_products.active`, so disabling a product hides it from
  the paywall but can never revoke a purchased entitlement. Adds `is_premium_by_app_user`.
- `/config` now fails loudly when the products query errors, instead of degrading a database
  failure into an empty product array behind HTTP 200.
- dashboard: `GET /api/products/[id]` added (was missing — F17); the pricing page renders the real
  row and shows an explicit failure state instead of a fabricated `Product` / `9.99` placeholder.
- dashboard: D6 disclosure rendered beside the product active toggle.
- **092** adds `paycraft_price_shadow_deltas` — the D11 Stage A divergence log — plus
  `paycraft_shadow_delta_record` (dedups by divergence shape with an occurrence counter, rather
  than one row per `/config` call) and `paycraft_shadow_read_recorded` (the Stage B admissibility
  gate; fails closed).
- `/config` now computes BOTH price-country chains. The SERVED price is unchanged (locale-derived,
  byte-identical to pre-deploy); the SHADOW chain is the corrected precedence
  (override → native SDK signal → server geo → locale) and every divergence is recorded. Every
  product row and the response envelope carry `served_country`/`served_provenance` and
  `shadow_country`/`shadow_provenance`.
  The bug this targets: web and desktop have no SDK, so `Accept-Language` there is a *language*
  preference — a US buyer whose browser prefers `fr-FR` is billed in EUR while the edge IP header
  already said US. Cut-over to the shadow chain requires `PAYCRAFT_PRICE_CUTOVER=1` **and** an
  operator-recorded read of the divergence (`core/scripts/paycraft-record-shadow-read.sh`).
- dashboard: `customer-geo.ts` now reads `x-vercel-ip-country` and `cloudfront-viewer-country` —
  both were documented but never present in the header array, so Vercel and CloudFront deployments
  silently fell through to the merchant default. It also returns provenance now.
- steady + cappy: wired the native StoreKit 2 bridge (Gradle export, `viewController(storeKit2Bridge:)`,
  the Swift shim, and the Xcode registration). Their iOS storefront country never resolved before,
  so an India buyer on an en-GB phone was billed in GBP. **Not yet device-verified.**
- **Resilience chain (AC-20..AC-24)** — `SuiteConfig?` no longer conflates four situations.
  New sealed `ConfigResult` (Loading / Fresh / Cached / Stale / Bundled / BuiltIn / Failed) is
  published on `PayCraft.configResultFlow`, and both config-failure paths now fall through
  **network → persisted cache → per-platform bundled fallback → built-in paywall** instead of
  bare-returning. The paywall skeleton is gated on `Loading` alone, so an HTTP error or an offline
  device no longer leaves a permanent spinner in front of a user — on hosts that gate onboarding
  behind the paywall, that previously stranded them inside a shipped app.
  Adds `readBundledSuiteConfigJsonOrNull()` (expect/actual across android/ios/jvm/js/wasmJs; web
  returns null by design), a `paycraft-fallback.json` template, `BuiltInPaywall`,
  `ConfigUnavailable` and `StaleConfigNotice`. An expired cache now says so instead of presenting
  last week's prices as current.
- `ConfigClient` is **deprecated** — it was never wired into the real fetch path, so its
  `catch → cache.read()` fallback never ran. That shape now lives inline in `PayCraft`. Kept rather
  than deleted because it is public API of a published artifact.
- **Paywall states (AC-25..AC-28)** — the three dead-end `BillingState` arms now have real
  surfaces. `DeviceConflict` names the conflicting device and offers all three resolution gates
  (host-driven OAuth, emailed one-time code, support) instead of two hardcoded lines that discarded
  the whole payload. `OwnershipVerified` shows an explicit transfer confirmation rather than
  claiming "your subscription is now active" before the transfer had happened. Empty-products
  renders an explanation and a retry instead of a disabled buy button. The premium arm exposes
  Restore and Manage subscription.
  Adds `PayCraftPaywallAction.SendOtpCode` — `BillingManager.requestOtpVerification()` existed with
  nothing dispatching to it, so the OTP gate could be verified but never started. OAuth is driven by
  a host-supplied `LocalPayCraftOAuthHandler`; without one the gate is omitted rather than rendered
  dead, since the SDK cannot mint an `idToken` itself.
  26 localised strings, new paywall-state test tags, and 13 Roborazzi goldens each paired with a
  named semantic assertion so no golden can be captured from a blank surface.
- **093** constrains `paycraft_price_shadow_deltas.served_provenance` / `shadow_provenance` to the
  provenance vocabulary. 092 constrained `platform` but not these, and the edge function cast a
  client-supplied `X-PayCraft-Country-Provenance` header past the type system — so arbitrary text
  reached the table an operator reads before authorising a price cut-over. The edge now whitelists
  the header as well; this is the column-level half.
- **Price-chain corrections (Stage A).** `resolveServed` no longer honours `?country=`/`x-country`.
  It had been doing so on the stated assumption that an override was already priced pre-deploy —
  it was not (pre-deploy read only `apiKey` and priced unconditionally off `Accept-Language`), so
  any request carrying an override was priced differently after the deploy than before. That is the
  one thing D11's staging exists to prevent. The override now lives only in the shadow chain.
  Also: the SDK arm is native-gated BEFORE the provenance header is consulted, so a web caller
  sending `X-PayCraft-Country-Provenance: storefront` can no longer be priced off its own
  Accept-Language; provider filtering and the response `locale` follow the country actually priced
  on rather than `Accept-Language`; and the edge's geo-header order and ISO-2/`XX` validation now
  match `dashboard/lib/customer-geo.ts`, which resolved five inputs differently between the two
  chains.
- **Localisation + resilience-surface corrections.** The resilience and built-in-paywall surfaces
  shipped with 17 hardcoded English literals — including every failure-reason body and the humanised
  cache age — while the strings.xml rows added for those exact surfaces sat unused. All now go
  through `stringResource`, with each age unit its own resource rather than an English suffix glued
  to a number. **10 strings across the module (3 of them pre-existing) used Android-style `\'`
  escaping, which Compose Resources does not process — users saw a literal backslash, e.g.
  "You\'re offline."** Replaced with U+2019.
  Also: `Failed(DECODE_ERROR).isRetryable` is now `false` (a malformed response is not fixed by
  asking again — the code's own comment said so while the code did the opposite); the
  device-conflict "N of M codes remaining today" line is omitted unless a real used-count is
  supplied, instead of always claiming the full daily budget; `DarkTemplate` imposes a dark scheme
  on the shared state composables, which were reading the host's scheme and rendering dark-on-black;
  the unused `OwnershipVerifiedDialog` public API was removed; and the manual-transfer support
  fallback no longer points at RFC 2606-reserved `support@example.com`.
- **091 (security)** revokes `anon`/`PUBLIC` EXECUTE on `tenant_products_upsert`,
  `tenant_pricing_upsert`, `tenant_products_delete`, `sync_event_emit`,
  `tenant_providers_set_account_label` and `_tenant_products_upsert_core`. Migration 084's
  ownership guard bypasses on a NULL `auth.uid()` for the trusted backend, and assumed anon could
  not reach these RPCs — but PostgreSQL grants EXECUTE to PUBLIC by default, so a holder of the
  PUBLISHABLE anon key could write any tenant's products. Verified closed: `HTTP 401 permission
  denied`, zero rows written; `authenticated` and `service_role` unaffected.

## [Unreleased] — unified country detection + per-platform provider routing

Adds a unified, cross-platform buyer-country signal and platform-aware provider selection, without touching the shipped 2.3.x storefront/native-price billing core. See `paycraft-provider-platform-onboarding` epic.

### Added

- **Compliant, dashboard-driven free-trial disclosure** — the paywall now states the full trial terms Google Play's Subscriptions policy requires: each trial-eligible plan card discloses the **post-trial price + cadence** on the offer itself (`"14-day free trial, then ₹299 / month"`), and the disclosure block states the trial **auto-renews** into a paid subscription and **how to cancel** before being charged. All three strings are tenant-configurable from the dashboard (`PaywallDto.trial_terms_template` / `trial_disclosure_title` / `trial_disclosure_body`, migration `077`) with localized SDK string-resource fallbacks, so copy changes need no host rebuild. Resolves the Reels Downloader (`com.sensei.social`) rejection where the paywall advertised a trial without stating its terms. Roborazzi golden `product_list.png` re-recorded as render evidence. Sample app updated to `branded-stack` + a 14-day trial to showcase the disclosure.
- **Unified country detection** — `CountryDetector` (`cmp-paycraft/.../CountryDetector.kt`) folds a new signal order `store storefront → server IP-geo → device/SIM → config locale → DEFAULT`, each tagged with a `CountryProvenance` (`AUTHORITATIVE_STORE` / `SERVER_IP_GEO` / `DEVICE_SIM` / `LOCALE_FALLBACK`). The `/config` edge function reads the hosting edge IP-country header (`x-vercel-ip-country` / `cf-ipcountry` / `cloudfront-viewer-country`) and returns `geo_country` + `geo_source`, so web/desktop (no store storefront) get an authoritative country instead of only the device locale. `CurrencyResolver.resolveCountry` gained a backward-compatible `serverGeo` param; the SDK re-resolves post-fetch and sends `X-PayCraft-Platform`.
- **Per-platform provider routing** — migration `075` adds a `platform` dimension (`ios/android/desktop/web/any`) to `tenant_routing_rules` + the upsert RPC. `checkout-router.ts` matches on platform (`platformMatches`); `/config` orders `providers[]` by the tenant's platform routing preference (`orderProvidersByPlatform`) so the SDK's `primaryProvider()` is the intended provider per platform (Stripe on desktop, Razorpay on Android, …) instead of an arbitrary `firstOrNull()`. Dashboard smart-routing editor gains a Platform column. `resolveCheckoutLane` (store-compliance) is unchanged and remains the outer guard.

### Fixed

- **Versioned migrations** — `supabase/migrations/` was blanket-gitignored, silently dropping every schema change from version control on deploy. `075` is now tracked via a `.gitignore` negation, with a note to track future migrations the same way.

## [2.2.0] — Google Play Payments-policy compliance + native billing

Makes PayCraft compliant with Google Play's Payments policy: on Android, digital-subscription checkout now transacts through **Google Play Billing** instead of opening an external web payment page (the anti-steering violation that flagged consumer apps such as Reels Downloader `com.sensei.social`). Web/link-out remains the path on web/desktop and for physical goods.

### Added

- **Hybrid native + web checkout routing** — `billing/CheckoutLane.kt` (`resolveCheckoutLane(platform, plan, isDigital)`): Android + digital + a configured `playProductId` → native Google Play Billing (`NativeBillingClient.purchase()`); web/desktop/iOS or physical → existing web payment link. `openUrl()` is now reachable only in the `Web` lane.
- **Native Google Play Billing (v8) + StoreKit2 clients** wired into checkout (`PlayBillingNativeClient`, `StoreKit2NativeBillingClient` + Swift shim).
- **Anti-steering guard** — on Android + digital with no `playProductId`, the paywall fails closed (`BillingState.Error`) and never opens a browser.
- **Server entitlement grant** — `supabase/functions/register-play-purchase/` validates the Play purchase token (Play Developer API) and reconciles the entitlement.
- **Store product IDs in config** — `play_product_id` / `app_store_product_id` on `ProductDto` + `BillingPlan`, flowed DB → config → SDK (migration `073`).
- **Dashboard store-product sync** — per-product Google Play / App Store ID fields; per-tenant encrypted Play service-account + App Store Connect `.p8` credentials (migration `074`); auto-create/sync subscriptions on Google Play (`monetization.subscriptions`) + App Store Connect (`subscriptions`) with write-back.

### Changed

- Dropped `macosX64`/`macosArm64` targets (Store5 5.1.0-alpha08 ships no macOS artifact; macOS is not a shipped platform — re-add when Store5 supports it).

## [Unreleased] — paycraft-v2-production-readiness epic

Closes the 5-phase production-readiness epic spanning vault, domain, DR, observability, and Maven publish gates. See `plan-layer/project-plans/mbs/PayCraft/active/paycraft-v2-production-readiness/PLAN.md` for the full spec.

### Added

- **Phase 3 DR pipeline** — `.github/workflows/daily-backup.yml` (daily 02:00 UTC pg_dump → Cloudflare R2), `infra/restore-from-r2.sh` with prod guardrail, `docs/DR_RUNBOOK.md` with RPO=24h/RTO=4h + monthly drill checklist
- **Phase 3 PCI scope statement** — `docs/PCI_SCOPE.md` (SAQ-A, founder-signed)
- **Phase 3 DPA sub-processor table** — inline 9-row table on `/legal/dpa`
- **Phase 4 edge rate-limit** — `dashboard/lib/edge-rate-limit.ts` (per-IP token bucket) + middleware shed on `/api/*` mutating routes
- **Phase 4 webhook rate-limit fan-out** — `_shared/webhook-rate-limit.ts` shared `withWebhookRateLimit({bucket})` wrapper applied to all 11 webhook handlers (Stripe, Razorpay, Cashfree, BTCPay, Flutterwave, Lemonsqueezy, Midtrans, Paddle, PayPal, Paystack, cloud-billing) with per-IP fallback before signature verification
- **Phase 4 Sentry helpers** — `_shared/sentry.ts` (Deno edge) + `dashboard/lib/sentry-events.ts` (failed payment / webhook retry / rate-limit / key-rotated event builders)
- **Phase 4 support ticketing** — `supabase/migrations/064_support_tickets.sql` (RLS), `dashboard/app/api/support/ticket/route.ts`, `supabase/functions/support-to-linear/index.ts` (Linear fan-out + Resend auto-reply)
- **Phase 4 SLA + incident docs** — `docs/SLA_DASHBOARD.md` (99.5% / 99.9% / p95 ≤ 30s targets, upptime config), `docs/INCIDENT_SIMULATION.md` (3 rehearsable scenarios + drill log)
- **Phase 4 `charge.refunded`** — Stripe webhook now downgrades `subscriptions.status` to `canceled` on full refund
- **Phase 4 API key rotation tracking** — `supabase/migrations/065_api_key_rotated_at.sql` adds `api_key_{test,live}_rotated_at` timestamp columns; `/api/api-keys/rotate` writes them + emits Sentry breadcrumb
- **Phase 5 Maven Central README** — `cmp-paycraft/README.md` ready for Sonatype publish
- **Phase 5 real-world case study** — `docs/REELS_DOWNLOADER_INTEGRATION.md` (end-to-end adoption proof)
- **Phase 5 RLS isolation contract test** — `dashboard/__tests__/api/rls-isolation.test.ts` (11 tests, 5 tables, validates 42501 deny-by-default)

### Changed

- Canonical domain migrated from `paycraft.cloud` to `paycraft.mobilebytesensei.com` across dashboard pages, sample apps, KMP SDK, infrastructure docs, and README/CHANGELOG. v2.0 announcement section below retains the historical name.
- `cmp-paycraft.PayCraftBackend.Cloud` now targets the Supabase project URL directly (decoupled from any specific dashboard hostname)
- `dashboard/lib/email.ts` sender uses `${PAYCRAFT_EMAIL_FROM}` env-var with `no-reply@paycraft.mobilebytesensei.com` fallback

### Documentation

- `docs/STRIPE_ACTIVATION.md` — Phase 1 platform Stripe activation runbook (3-7 day window)
- `docs/PAYCRAFT_AS_TENANT_ONE.md` — Phase 1 dogfooding runbook
- `ROADMAP.md` — live phase tracker (new file)

## [2.0.0] - 2026-06-06

### Cloud SaaS launch — paycraft.cloud

PayCraft v2.0 ships `paycraft.cloud` as a managed billing SaaS: configure products, pricing,
paywall templates, and providers from a dashboard — your app code collapses to a single call.
In-code `PayCraft.configure {}` remains fully supported for teams that prefer it.

#### New — Cloud dashboard configuration path

```kotlin
PayCraft.initialize(apiKey = "pk_live_…")  // everything else from paycraft.cloud
```

- **Thin SDK init** — `PayCraft.initialize(apiKey, backend?)`. All config fetched via `/v2/config`
  with offline cache (`SuiteConfig` — products, providers, pricing, paywall, branding, locale).
- **`PayCraftBackend`** — `Cloud` (default), `SelfHosted(supabaseUrl, supabaseAnonKey)`, `Mock` (testing).
- **3 paywall templates** — `Minimal`, `Premium`, `Dark` — selectable in the dashboard, rendered
  client-side from `SuiteConfig.paywall.template`. Custom templates via `PayCraftPaywall(content = …)`.
- **`MobileByteSenseiTheme`** — default paywall theme with PayCraft brand tokens; per-tenant
  override via dashboard.

#### New — Provider bottom sheet + branding

- **`ProviderPicker`** sealed interface — `AutoSkipWhenSingle` (default), `BottomSheet(maxVisible)`,
  `Inline` strategies. Multi-provider tenants see a locale-filtered provider selection sheet.
- **`Branding`** sealed interface — `Attribution` (Free tier, shows "Powered by PayCraft"),
  `None` (Pro+), `Custom(footer)` (Enterprise). Rendered via `BrandingFooter` composable.

#### New — Dashboard

Next.js 14 dashboard at `paycraft.cloud`:

- Onboarding wizard — app creation → provider OAuth → first product → API key
- Product/pricing manager — Subscription, Trial, Lifetime types; per-country pricing
- Paywall designer — live preview with template + theme controls
- Provider management — Stripe Connect OAuth, Razorpay, Paddle; multi-provider ordering
- Analytics — MRR, churn, subscriber growth; per-cohort + A/B experiments
- Team & billing — RBAC (Owner / Admin / Viewer), tier enforcement, upgrade flow
- Audit log — all dashboard actions with actor, timestamp, diff

#### New — Production infrastructure (Phase 13)

- Cloudflare DNS + Vercel deployment with security headers (HSTS, CSP, X-Frame-Options)
- Sentry error tracking (client + server)
- BetterStack uptime monitoring + SLA dashboard
- Postmark transactional emails (6 templates: welcome, team-invite, limit-warn, limit-hit, webhook-fail, sub-expiry)
- Rate limiting policy + GDPR/SOC2 compliance docs
- CI/CD: 3-job deploy pipeline + smoke test workflow

#### New — Server (Phases 1–2)

- 7 new Supabase migrations (028–034): `paycraft_tenants`, `paycraft_api_keys`,
  `paycraft_products`, `paycraft_providers`, `paycraft_paywall_config`, `paycraft_usage_events`,
  `paycraft_team_members`
- 3 new Edge Functions: `/v2/config` (suite config fetch), `/v2/billing` (event ingestion),
  `stripe-connect-oauth` (provider auth flow)

#### New — Self-host Enterprise (Phase 11)

- `PayCraftBackend.SelfHosted(supabaseUrl, supabaseAnonKey)` overload
- `SELF_HOST_GUIDE.md` + Helm chart + Docker Compose stack + license key validation

#### Preserved unchanged

- `PayCraft.configure {}` — fully supported in-code configuration path
- `BillingManager`, `SyncPolicy`, `PayCraftService` engine
- `PayCraftPaywall()` composable signature unchanged
- Webhooks, migrations 014–027 (including trial schema 026/027 from v1.1)
- 17 unit tests + 7 SQL assertions from v1.1 trial support

#### Configuration path comparison

| | In-code | Cloud dashboard |
|---|---|---|
| Config location | Kotlin source | paycraft.cloud |
| SDK call | `PayCraft.configure { … }` | `PayCraft.initialize(apiKey)` |
| Price change | Code change + release | Dashboard edit — live instantly |
| Paywall template | Code | Dashboard |
| Self-host | ✅ native | ✅ `SelfHosted` backend |

Migration guide: [docs/MIGRATION_V2.md](docs/MIGRATION_V2.md)

---

## [1.4.0] - 2026-04-28

### Added
- **Smart sync cache-first billing** — `PayCraftBillingManager` now reads cached `SubscriptionStatus` synchronously in `init`, eliminating the `Loading` flash on app launch. Supabase is only called when the cache is stale or missing.
- **`SyncPolicy`** — tiered sync intervals based on subscription state:
  - Weekly: premium with >7 days to expiry
  - Daily: free users, cancelled subscriptions, or 1-7 days to expiry
  - Hourly: <24 hours to expiry (catches renewals/expirations quickly)
- **`refreshStatus(force: Boolean = false)`** — new parameter on `BillingManager.refreshStatus()`. Default (`false`) respects `SyncPolicy`; pass `true` to always fetch from Supabase (e.g., post-checkout polling).
- **`PayCraftStore` cache methods** — `cacheSubscriptionStatus()`, `getCachedSubscriptionStatus()`, `getLastSyncedAt()`, `clearCache()` with default no-op implementations for backward compatibility.
- **`PayCraftSettingsStore` cache persistence** — cached status stored via `multiplatform-settings` (survives app restarts).
- **`currentTimeMillis()` expect/actual** — KMP time provider for Android, JVM, iOS, macOS, JS, and WasmJS.

### Changed
- `refreshStatus()` default behavior changed from always-fetch to smart sync. This is source-compatible but a **behavioral change**.
- `logOut()` and `revokeCurrentDevice()` now clear the subscription cache.
- `applyPremiumResult()` now writes to cache after every successful Supabase sync.

### Migration Guide
If your app calls `refreshStatus()` after a payment checkout (e.g., returning from Stripe), update to:
```kotlin
billingManager.refreshStatus(force = true)
```
All other call sites (init, ON_RESUME, screen transitions) work correctly with the new smart sync default.

## [1.3.0] - 2026-04-27

### Added
- Device conflict resolution (OAuth Gate 1 + OTP Gate 2)
- `confirmDeviceTransfer()` for explicit user-confirmed transfers
- `OwnershipVerified` billing state with verification method tracking
- Comprehensive `PayCraftLogger` debug logging
