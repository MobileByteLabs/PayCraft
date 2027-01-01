# PayCraft SDK + Dashboard Audit — 2026-12-19

Scope: `cmp-paycraft*` client SDK (KMP + web lanes), the Next.js dashboard, the Supabase
edge functions + migrations, and the new-tenant onboarding path. Static code audit
(no live tenant key was available). Findings cite `file:line`.

## The one-line verdict

Signature verification and the SDK's init/resilience core are genuinely solid. But across
three independent lanes the same shape recurs: **a payment succeeds at the provider and
access never unlocks** — on specific PSPs because of a period-field bug, and for *every new
tenant* because onboarding records a provider connection that never happened.

---

## 🔴 Blockers — a paying customer gets no access

### B1. Null-period "active" grants read as NOT premium (BTCPay, Flutterwave, Midtrans)
The subscriptions premium gate requires `status IN ('active','trialing') AND current_period_end > now()`
with no lifetime/null branch (`supabase/migrations/177_premium_check_returns_bound_email.sql:44`,
`176_device_premium_counts_store_entitlements.sql:69`). These webhooks grant `status:"active"` with
`periodEnd: null` — `supabase/functions/btcpay-webhook/index.ts:68`,
`flutterwave-webhook/index.ts:60`, `midtrans-webhook/index.ts:76`. `NULL > now()` → false → the buyer
is not premium on the email path. Stripe's author knew this and sets lifetime to `now()+100yr`
(`stripe-webhook/index.ts:311`); these did not.

### B2. LemonSqueezy period fields are inverted → every active LS sub is not premium
`supabase/functions/lemonsqueezy-webhook/index.ts:71-72` maps `periodStart = renews_at` (the future
next-bill date) and `periodEnd = ends_at` (null until cancellation). Active subs therefore get
`current_period_end = null` → same dead gate as B1. The two fields are swapped relative to meaning.

### B3. Onboarding "Connect a payment provider" step connects nothing
`dashboard/app/onboarding/page.tsx:418-464` — "Connect with Stripe", "Add Razorpay keys", and
"skip for now" all fire the same `markStep("A2", passed)` (`:198`, `:255`). The real Stripe OAuth
start route (`dashboard/app/api/providers/stripe/oauth/start/route.ts`) exists and is never called;
no Razorpay keys are collected. Every new tenant finishes the wizard at "API keys ready" with zero
providers connected → cannot take a charge.

### B4. The onboarding source-of-truth records a *false* "provider-connected = passed"
`dashboard/lib/onboarding-state.ts:73-84` — `validateStepWrite` checks only that `evidence` is
*present*, never *true* — so B3 writes `A2: passed` even on "skip". This is the phantom-truth class
migration 117's own header was written to kill ("a structural check standing in for a functional
one"). It also poisons any `/idea-paycraft-onboard*` heal that trusts this state.

---

## 🟠 Major — money/access correctness, security, DX

### Backend
- **M1. Paystack `charge.success` corrupts the subscription id** (`paystack-webhook/index.ts:108-125`):
  renewal stores `provider_subscription_id = plan_code` (not `subscription_code`), updating by email.
  Renewals never advance the period, and a later `disable`/`not_renew` matches zero rows → cancel is a
  silent no-op, so cancelled Paystack subs stay "active" forever.
- **M2. PayPal renewals are never applied** (`paypal-webhook/index.ts:86`): only `BILLING.SUBSCRIPTION.*`
  is mapped; the recurring `PAYMENT.SALE.COMPLETED` is ignored, so `current_period_end` never advances —
  a billed subscriber drops to Free at the first renewal.
- **M3. Refund parity hole** across Razorpay, Paddle, PayPal, Paystack, LemonSqueezy, BTCPay, Flutterwave
  — none revoke on a provider refund (only Stripe, Midtrans, and the native stores do). A refunded buyer
  keeps entitlement to period end; on a lifetime row, forever.
- **M4. Cashfree subscriptions (UPI Autopay) acked-and-ignored** (`cashfree-webhook/index.ts:347`) with no
  guard stopping a subscription product from being sold through that lane → authorizations grant nothing.

### SDK
- **M5. `isPremium` / `restore()` / `billingState` aren't on the advertised entry point.** The docs'
  one-liner is `PayCraft.initialize(...)`, but those capabilities live on a Koin-resolved
  `PayCraftRepository`/`BillingManager` (`cmp-paycraft-core/.../core/BillingManager.kt:25`), never mentioned.
- **M6. Token storage.** iOS device token in `NSUserDefaults`, not Keychain
  (`cmp-paycraft-core/src/iosMain/.../platform/DeviceTokenStore.ios.kt:15`, shipped `TODO(security)`);
  web lane keeps the token in `localStorage` (`cmp-paycraft-web/.../TokenStore.kt:26`) → any XSS on the
  host page becomes subscription cancel/takeover.
- **M7. Self-hosted web silently falls back to Cloud's anon key** (`cmp-paycraft-web/.../PayCraftWeb.kt:62`):
  pass `backendUrl` but forget `anonKey` → PayCraft Cloud's key goes to your own Supabase → opaque 401s.
  The KMP `SelfHosted` path correctly requires both.
- **M8. Test/live mode resolved differently web vs KMP:** web infers from key prefix (`PayCraftWeb.kt:68`);
  KMP ignores the prefix and uses build type (`PayCraft.kt:192`). Same key → app hits test, website hits live.

### Dashboard / onboarding
- **M9. First product can be created in the wrong app** (`onboarding/page.tsx:494` POSTs `/api/products`
  with no tenant_id; `api/onboarding/provision/route.ts` never sets the active-app cookie). Same cross-app
  bug the state GET was already fixed for — left unfixed on the product path.
- **M10. Dead-end dashboard, no go-live checklist.** Post-onboarding the tenant lands on an all-zero
  Overview; "in setup" is text, not a CTA. The readiness + paywall-gap data already exists
  (`/api/v1/readiness`, `api/products/route.ts:49`) but is never surfaced as a guided go-live card.

---

## 🟡 Minor / hardening

**Backend:** Midtrans `pending → active` optimistic grant (`midtrans-webhook/index.ts:54`, masked by B1
today); non-constant-time HMAC compares (btcpay/lemonsqueezy/paystack/midtrans/razorpay/flutterwave);
`google-rtdn`/`apple-server-notifications` don't authenticate the *caller* (safe against forged grants —
both re-fetch truth — but allow resource-burn POSTs); `get_billing_issue` granted to `anon` (migration 233).

**SDK:** blank/mis-injected key boots silently to Free (only `isConfigured` signals); no typed-coupon path
on web (KMP has `applyCoupon`); `restoreStorePurchases()` returns `false` indistinguishably from "nothing to
restore"; `PayCraft.checkout()` throws untyped if called before config loads; background failures only reach
an opt-in `lastError` flow.

**Dashboard:** misleading `pk_live_` masking for wizard-provisioned one-key tenants; two provisioning paths
mint keys in incompatible formats (`provision` = one `pk_` key; `setup` = split `pk_test_`/`pk_live_`);
wizard records only A2+A4 (A1/A3/A5 never written); dead `href="#"` links in the onboarding footer + 3
dashboard views; team "pending invitations" not persisted.

---

## Two cross-cutting root causes (fix these and a cluster collapses)

1. **The premium gate hard-requires `current_period_end > now()` with no null/lifetime branch.** Every
   "grant now, expiry later" webhook (B1, B2, M1, M2) collides with it. Durable fix: one shared rule —
   either give the subscriptions gate a null-means-forever branch (mirroring entitlement_records /
   migration 090), or make every one-time/renewal path compute a real `periodEnd` the way Stripe
   (`now()+100yr`) and Cashfree (`computePeriodEnd`) already do. Retires B1, B2, and the renewal halves of
   M1/M2.

2. **"Evidence present" is treated as "evidence true."** B3/B4 and the wizard's self-asserted `markStep`
   exist because `validateStepWrite` never probes. Fix: mark `A2 passed` only on a verified connection
   (real OAuth return / key validation), and give `setup`-provisioned apps an `onboarding_app_state` row
   (today the `/apps/new` path creates none, so migration 117's "resume a half-finished app" promise is
   unfulfilled for it).

---

## Provider × capability matrix (backend)

| Provider | sig-verify | maps events | calls handler | refunds | cancels | renewals | notes |
|---|---|---|---|---|---|---|---|
| stripe | ✅ | ✅ | ✅ | ✅ (full only) | ✅ | ✅ | reference impl; lifetime = `now()+100yr` |
| razorpay | ✅ | ✅ | ✅ | ❌ | ✅ | ✅ | |
| paddle | ✅ | ✅ | ✅ | ❌ | ✅ | ⚠️ via `subscription.updated` only | no `transaction.*` |
| paypal | ✅ | ✅ | ✅ | ❌ | ✅ | ❌ (M2) | `PAYMENT.SALE.COMPLETED` unmapped |
| paystack | ✅ | ✅ | ✅ | ❌ | ⚠️ broken by M1 | ⚠️ broken by M1 | id corruption |
| lemonsqueezy | ✅ | ✅ | ✅ | ❌ | ✅ | ⚠️ | period mapping inverted (B2) |
| midtrans | ✅ | ⚠️ partial | ✅ | ✅ | ✅ | ❌ one-time | `pending→active` optimistic |
| flutterwave | ✅ | ⚠️ partial | ✅ | ❌ | ✅ | ❌ one-time | `periodEnd:null` (B1) |
| btcpay | ✅ | ✅ | ✅ | ❌ (crypto) | ✅ | ❌ one-time | `periodEnd:null` (B1) |
| cashfree | ✅ | ⚠️ one-time only | ✅ | ❌ | ❌ | ❌ | SUBSCRIPTION_* unimplemented (M4) |
| google_play (RTDN) | n/a (re-fetches truth) | ✅ | ✅ | ✅ | ✅ | ✅ | no caller auth |
| app_store (ASSN-V2) | ✅ JWS ES256 | ✅ | ✅ | ✅ | ✅ | ✅ | no caller auth |

Every webhook verifies its signature and fails closed. No webhook trusts the body blindly. The gaps are
in event coverage, period-end semantics, and refund parity — not in authentication.

---

## New-tenant journey (signup → first charge)

| Step | What happens | Gap |
|---|---|---|
| Signup | `/auth/signup` → Google OAuth only | fine (intentional) |
| OAuth callback | first-timers → `/onboarding`; returning → `/subscribers` | returning users never see the checklist |
| Name app | `/api/onboarding/provision` creates tenant + one-key `pk_` | doesn't set active-app cookie (M9) |
| Connect provider | all buttons advance + mark `A2 passed` | **B3 + B4** — nothing is connected; SoT lies |
| Create product | POST `/api/products` (no tenant_id) | **M9** — can land in the wrong app |
| Get API key | shows key + snippet | misleading `pk_live_` masking; no "you still need a provider" warning |
| Land on dashboard | zero-metrics Overview | **M10** — no go-live checklist, dead end |

---

## Suggested fix order
1. **B1 + B2** (shared period-gate fix) — restores access for paying BTCPay/Flutterwave/Midtrans/LemonSqueezy
   customers today.
2. **B3 + B4** — wire the real provider-connect in the wizard; gate `A2 passed` on a verified connection.
   Stops shipping un-chargeable tenants.
3. **M1, M2, M3** — Paystack id + PayPal renewals + refund revocation across PSPs.
4. **M6, M7** — token storage (Keychain / httpOnly or hardened) + self-hosted anon-key guard.
5. **M9, M10, M5** — onboarding correctness + a go-live checklist + document the entitlement surface.
