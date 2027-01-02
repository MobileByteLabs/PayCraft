# PayCraft

[![CI](https://github.com/MobileByteLabs/PayCraft/actions/workflows/gradle.yml/badge.svg)](https://github.com/MobileByteLabs/PayCraft/actions/workflows/gradle.yml)
[![Maven Central](https://img.shields.io/maven-central/v/io.github.mobilebytelabs/cmp-paycraft?label=Maven%20Central)](https://central.sonatype.com/artifact/io.github.mobilebytelabs/cmp-paycraft)
[![npm](https://img.shields.io/npm/v/paycraft?label=CLI)](https://www.npmjs.com/package/paycraft)
[![Kotlin](https://img.shields.io/badge/kotlin-2.1.0-blue.svg?logo=kotlin)](http://kotlinlang.org)
[![License](https://img.shields.io/badge/License-Apache%202.0-blue.svg)](https://opensource.org/licenses/Apache-2.0)

> **Craft your own billing. Any provider. Any platform. 15 minutes.**

Self-hosted, provider-agnostic billing library for Kotlin Multiplatform apps.
Uses **Supabase** as the source of truth — your app never talks to a payment provider directly.
Open-source SDK + optional [hosted dashboard](https://paycraft.mobilebytesensei.com) for subscriber management and analytics.

```
Client App ──→ PayCraft SDK ──→ Supabase (source of truth)
                                  ↑
Payment Provider ──webhook──────┘
                                  ↑
Dashboard ──────────────────────┘
```

---

## Quick Start

### Option A: CLI (fastest)

```bash
npx paycraft init
```

The CLI scaffolds your Supabase schema, Edge Functions, and app configuration interactively.

### Option B: Claude AI (recommended for KMP apps)

The fastest way to add PayCraft billing to your KMP app — no cloning, no setup, one prompt.

### Step 1 — Open Claude Code in your KMP app

```bash
cd /path/to/your-kmp-app
claude
```

### Step 2 — Paste this one prompt

```
Fetch https://raw.githubusercontent.com/mobilebytelabs/paycraft/main/client-skills/paycraft-adopt.md
Save it to .claude/commands/paycraft-adopt.md in this project, then run /paycraft-adopt.
```

That's it. Claude handles everything from here:

| Phase | What Claude does | What you do |
|-------|-----------------|-------------|
| **Bootstrap** | Searches for PayCraft locally, offers to clone it if not found — **asks where on your system** | Pick a location (or press Enter for `~/paycraft/`) |
| **Phase 1 — ENV** | Creates `.env`, walks you through each credential | Answer ~8 questions (Supabase keys, Stripe key, plans) |
| **Phase 2 — Supabase** | Applies migrations, creates RPCs, deploys webhook, verifies every step | Nothing |
| **Phase 3 — Stripe** | Creates test product, prices, payment links automatically via Stripe MCP | 2 browser steps: add webhook endpoint + enable portal |
| **Phase 4 — Client** | Adds dependency, wires `payCraft(apiKey = …)` into Koin + a release-build key guard, adds paywall UI | Nothing |
| **Phase 5 — Verify** | Writes real DB row, calls `is_premium()`, confirms `true`, cleans up | Nothing |

**Result:** fully operational billing in test mode. No real charges until you opt in.

### Re-run individual phases anytime

After setup, these commands are available in your project:

```
/paycraft-adopt-env        ← re-collect credentials (key rotation)
/paycraft-adopt-supabase   ← re-deploy webhook or re-apply migrations
/paycraft-adopt-stripe     ← create live products when ready to ship
/paycraft-adopt-client     ← re-integrate into a different app
/paycraft-adopt-verify     ← re-verify after any config change
/paycraft-adopt-migrate    ← migrate to new Supabase/Stripe account or switch providers
```

### Deployment context

After setup completes, your app contains a `.paycraft/` directory — a complete record of
how PayCraft is configured in your project:

```
your-app/
├── .env                      ← gitignored (auto-added by setup) — all PayCraft keys
└── .paycraft/
    ├── config.json           ← setup answers — safe to commit
    ├── deployment.json       ← resource IDs, no secrets — safe to commit
    ├── supabase/             ← SQL + Edge Function backup — safe to commit
    └── backups/              ← gitignored — timestamped .env copies
```

Step 5 automatically adds `.env` and `.paycraft/backups/` to your `.gitignore`.
Everything else in `.paycraft/` is safe to commit as deployment documentation.

### Prerequisites

- [Claude Code](https://claude.ai/code) CLI (`npm install -g @anthropic-ai/claude-code`)
- KMP app with Koin DI
- [Supabase](https://supabase.com) project (free tier works)
- [Stripe](https://stripe.com) or [Razorpay](https://razorpay.com) account (test mode for setup)

### Migrate later

Moving to a new Supabase org, rotating Stripe accounts, or switching from Stripe to Razorpay?

```
/paycraft-adopt-migrate
```

Claude shows your current deployment, asks what's changing, backs up your `.env`, collects
only the new credentials, re-deploys only the affected components, and re-verifies end-to-end.
No full re-setup. Subscriber data migration included (optional).

| Migration | Command handles |
|-----------|----------------|
| New Supabase project | Re-deploys migrations + webhook, migrates subscriber data |
| New Stripe account | Re-creates products, prices, payment links, webhook |
| New Razorpay account | Re-creates plans, payment links, webhook |
| Stripe → Razorpay | Full provider switch, updates app config |
| Razorpay → Stripe | Full provider switch, updates app config |

### Option C: Claude Desktop / any MCP client (no repo clone)

PayCraft runs a [Model Context Protocol](https://modelcontextprotocol.io) server over its management
API. Point **any** MCP client — Claude Desktop, Cursor, or Claude Code — at it, and the assistant can
set billing up end to end: it calls **`paycraft_adopt`** first, which returns the whole playbook (the
backend tool order **and** the client-SDK integration for your platform), then drives the rest with
your key's scopes. You do not hand it to Claude Code to "fix the payment system" — you connect the
MCP and it sets up for you.

```
https://mcp.paycraft.mobilebytesensei.com/
```

**Claude Desktop** — add to `claude_desktop_config.json`:

```json
{
  "mcpServers": {
    "paycraft": {
      "command": "npx",
      "args": ["-y", "mcp-remote", "https://mcp.paycraft.mobilebytesensei.com/",
               "--header", "Authorization: Bearer ${PAYCRAFT_KEY}"],
      "env": { "PAYCRAFT_KEY": "pcsk_your_key_here" }
    }
  }
}
```

**Claude Code / any client:**

```bash
claude mcp add --transport http paycraft https://mcp.paycraft.mobilebytesensei.com/ \
  --header "Authorization: Bearer $PAYCRAFT_KEY"
```

Create the `pcsk_` key under **Settings → Developer API** and grant only the scopes the assistant
needs — a read-only key cannot spend money. Full tool list, scopes and the security model:
[docs/MCP_SERVER.md](docs/MCP_SERVER.md).

---

## Features

- **Multi-provider** — Stripe, Razorpay, Paddle, PayPal, LemonSqueezy, Flutterwave, Paystack, Midtrans, BTCPay, or bring your own
- **No fees** — zero per-transaction cuts (beyond your payment provider)
- **Self-hosted or Cloud** — own your data in Supabase, or use the hosted dashboard
- **Multi-tenant** — single deployment serves multiple apps with isolated data
- **KMP + Compose** — works on Android, iOS, macOS, JVM, JS, and Wasm
- **Device binding** — per-device premium verification with conflict resolution
- **Paywall UI included** — `PayCraftSheet`, `PayCraftPlanBanner`, `PayCraftRestore` out of the box
- **Plugin system** — community-contributed providers as separate Maven artifacts
- **Web dashboard** — subscriber management, revenue analytics, webhook monitoring
- **CLI tooling** — `npx paycraft init` scaffolds everything in minutes
- **Koin DI** — drop in `PayCraftModule`, get `BillingManager` everywhere

---

## Manual Setup

If you prefer to set up without Claude AI, see [docs/QUICK_START.md](docs/QUICK_START.md).

### Add dependency

```toml
# gradle/libs.versions.toml
[versions]
paycraft = "LATEST_VERSION"   # check Maven Central badge above

[libraries]
paycraft = { module = "io.github.mobilebytelabs:cmp-paycraft", version.ref = "paycraft" }            # paywall UI (brings core)
# paycraft-core = { module = "io.github.mobilebytelabs:cmp-paycraft-core", version.ref = "paycraft" }  # logic only, no Compose
```

```kotlin
// shared/build.gradle.kts — commonMain ONLY
commonMain.dependencies {
    implementation(libs.paycraft)
}
```

### Configure (before Koin)

```kotlin
PayCraft.configure {
    supabase(
        url = BuildConfig.SUPABASE_URL,
        anonKey = BuildConfig.SUPABASE_ANON_KEY,
    )
    provider(
        StripeProvider(
            paymentLinks = mapOf(
                "monthly"   to BuildConfig.STRIPE_MONTHLY_LINK,
                "quarterly" to BuildConfig.STRIPE_QUARTERLY_LINK,
                "yearly"    to BuildConfig.STRIPE_YEARLY_LINK,
            ),
            customerPortalUrl = BuildConfig.STRIPE_PORTAL_URL,
        )
    )
    plans(
        BillingPlan(id = "monthly",   name = "Monthly",   price = "₹99",  interval = "/month"),
        BillingPlan(id = "quarterly", name = "Quarterly", price = "₹249", interval = "/3 months"),
        BillingPlan(id = "yearly",    name = "Yearly",    price = "₹799", interval = "/year", isPopular = true),
    )
    benefits(
        BillingBenefit(icon = Icons.Default.Block,    text = "Ad-free experience"),
        BillingBenefit(icon = Icons.Default.Download, text = "Unlimited downloads"),
    )
    supportEmail("support@yourdomain.com")
}
```

### Add Koin module

```kotlin
startKoin {
    modules(yourModules, PayCraftModule)
}
```

### Add UI

```kotlin
// Upgrade, manage and restore are handled inside the SDK — no state, no callbacks.
PayCraftPlanBanner()

// The subscription section for a settings screen: status, manage, restore.
PayCraftPlanSection(header = { Text("Subscription") })
```

Raise the paywall from your own button when you want to:

```kotlin
var showPaywall by remember { mutableStateOf(false) }
Button(onClick = { showPaywall = true }) { Text("Go Premium") }
PayCraftSheet(visible = showPaywall, onDismiss = { showPaywall = false })
```

### Gate premium features

```kotlin
val isPremium by billingManager.isPremium.collectAsState()

if (isPremium) PremiumContent() else FreeContent()
```

---

## Providers

| Provider | Status | Checkout | Webhook |
|----------|--------|----------|---------|
| Stripe | Stable | Payment Links | `stripe-webhook` |
| Razorpay | Stable | Payment Links | `razorpay-webhook` |
| Paddle | Ready | Overlay Checkout | `paddle-webhook` |
| PayPal | Ready | Smart Buttons | `paypal-webhook` |
| LemonSqueezy | Ready | Hosted Checkout | `lemonsqueezy-webhook` |
| Flutterwave | Ready | Standard Checkout | `flutterwave-webhook` |
| Paystack | Ready | Popup Checkout | `paystack-webhook` |
| Midtrans | Ready | Snap | `midtrans-webhook` |
| BTCPay | Ready | Invoice | `btcpay-webhook` |
| Custom | Stable | Any URL | Implement `PaymentProvider` |

## UI Components

| Component | Description |
|-----------|-------------|
| `PayCraftSheet` | Conditional bottom-sheet paywall |
| `PayCraftPaywall` | Full-screen paywall |
| `PayCraftPlanBanner` | Settings row — upgrade CTA or premium status |
| `PayCraftRestore` | Email-based restore purchases dialog |
| `PayCraftPremiumGuard` | Gate any composable behind premium |

## Supported Platforms

| Platform | Targets |
|----------|---------|
| Android | `android` |
| iOS | `iosArm64`, `iosSimulatorArm64` |
| JVM | `jvm` |
| JavaScript | `js` (Browser, Node.js) |
| WebAssembly | `wasmJs` (Browser) |

## Modules

| Module | What it is |
|---|---|
| `cmp-paycraft-core` | All PayCraft logic — config, region pricing, identity, entitlement, device registration, checkout routing. No Compose; every target above |
| `cmp-paycraft` | The Compose paywall and gates over core — what KMP apps depend on |
| `cmp-paycraft-navigation` | Navigation Compose destination for the paywall |
| `cmp-paycraft-web` | Browser SDK (`PayCraftWeb`, ES module + TypeScript) over core; vendored into websites, not on Maven |

Upgrading from 2.x: see [`MIGRATION_3.0.md`](MIGRATION_3.0.md).

---

## Dashboard

The PayCraft web dashboard provides tenant admins with:

- **Subscriber management** — search, filter, export, manual actions
- **Revenue analytics** — MRR, churn, cohorts, LTV
- **Webhook monitoring** — delivery status, payload inspection, manual retry
- **Provider configuration** — manage keys, test connectivity
- **Usage & billing** — for multi-tenant cloud deployments

Live: [paycraft.mobilebytesensei.com](https://paycraft.mobilebytesensei.com)

---

## Architecture

PayCraft uses a multi-tenant architecture where each app gets isolated data within a shared Supabase deployment:

```
┌─────────────┐     ┌─────────────┐     ┌─────────────┐
│  App A      │     │  App B      │     │  App C      │
│  (SDK)      │     │  (SDK)      │     │  (SDK)      │
└──────┬──────┘     └──────┬──────┘     └──────┬──────┘
       │                   │                   │
       │  X-PayCraft-API-Key header            │
       └───────────┬───────┴───────────────────┘
                   ▼
          ┌────────────────┐
          │   Supabase     │
          │  (RPCs + RLS)  │◄──── Webhooks (per-tenant URLs)
          └────────┬───────┘
                   ▼
          ┌────────────────┐
          │   Dashboard    │
          │  (Next.js)     │
          └────────────────┘
```

Self-hosted users: omit the API key — RPCs default to single-tenant mode.

---

## Documentation

- [Quick Start](docs/QUICK_START.md) — manual 15-minute setup guide
- [Architecture](docs/ARCHITECTURE.md) — how it works under the hood
- [Providers](docs/PROVIDERS.md) — all 9 providers + custom
- [Customization](docs/CUSTOMIZATION.md) — theme, slot API, custom UI
- [Security](docs/SECURITY.md) — webhook verification, key management, RLS
- [Claude Skills](docs/CLAUDE_SKILLS.md) — all available Claude commands
- [Documentation site](https://mobilebytelabs.github.io/PayCraft/) — full Docusaurus site (per-platform guides, concepts)

---

## Platform Examples

See [`paycraft-sample/`](paycraft-sample/) for minimal per-platform projects:

- [`android-compose/`](paycraft-sample/android-compose/) — Android Compose + Koin
- [`ios-swiftui/`](paycraft-sample/ios-swiftui/) — SwiftUI wrapper
- [`desktop-jvm/`](paycraft-sample/desktop-jvm/) — Desktop Compose
- [`web-wasm/`](paycraft-sample/web-wasm/) — Browser WasmJs

---

## Plugin System

Create custom provider plugins as separate Maven artifacts:

```kotlin
class MyGatewayPlugin : ProviderPlugin {
    override val providerId = "my-gateway"
    override fun createProvider(config: PluginConfig): PaymentProvider { ... }
}
```

See [`plugin-template/`](plugin-template/) for a starter template.

---

## Building

```bash
./gradlew jvmTest          # run tests
./gradlew :sample-app:run  # desktop sample
./gradlew :sample-app-android:installDebug  # Android sample (shared UI from :sample-app)
./gradlew spotlessApply    # format
./gradlew detekt           # lint
```

## Releasing

```bash
./scripts/release.sh
# or: /lib-release in Claude Code
```

## Live Services

| Service | URL |
|---------|-----|
| Documentation | [mobilebytelabs.github.io/PayCraft](https://mobilebytelabs.github.io/PayCraft/) |
| Dashboard | [paycraft.mobilebytesensei.com](https://paycraft.mobilebytesensei.com) |
| CLI | [npmjs.com/package/paycraft](https://www.npmjs.com/package/paycraft) |
| SDK | [Maven Central](https://central.sonatype.com/artifact/io.github.mobilebytelabs/cmp-paycraft) |

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md).

## License

```
Copyright 2026 MobileByteLabs

Licensed under the Apache License, Version 2.0 (the "License");
you may not use this file except in compliance with the License.
You may obtain a copy of the License at

    http://www.apache.org/licenses/LICENSE-2.0

Unless required by applicable law or agreed to in writing, software
distributed under the License is distributed on an "AS IS" BASIS,
WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
See the License for the specific language governing permissions and
limitations under the License.
```
