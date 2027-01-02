---
id: MCP_SERVER
title: MCP server
sidebar_label: MCP server
description: Give an AI assistant scoped, auditable access to PayCraft — provider readiness, product sync, subscribers and audit.
---

# MCP server

A [Model Context Protocol](https://modelcontextprotocol.io) server over the management API. Point
any MCP client at it and an assistant can answer "can we test payments yet", explain what is
blocking a provider, and run a product sync — with exactly the permissions the key you give it
carries.

```
https://mcp.paycraft.mobilebytesensei.com/
```

Transport is Streamable HTTP; authentication is the same `pcsk_` bearer token as the REST API.

## Connect

Create a key under **Settings → Developer API** and grant it only the scopes the assistant needs. Need
more later? Use **Edit scopes** on the existing key — it takes effect immediately and the key value
stays the same, so the assistant's configuration does not change.

### Claude Code

```bash
claude mcp add --transport http paycraft https://mcp.paycraft.mobilebytesensei.com/ \
  --header "Authorization: Bearer $PAYCRAFT_KEY"
```

### Claude Desktop

In `claude_desktop_config.json`:

```json
{
  "mcpServers": {
    "paycraft": {
      "command": "npx",
      "args": [
        "-y", "mcp-remote", "https://mcp.paycraft.mobilebytesensei.com/",
        "--header", "Authorization: Bearer ${PAYCRAFT_KEY}"
      ],
      "env": { "PAYCRAFT_KEY": "pcsk_your_key_here" }
    }
  }
}
```

### Any client

```bash
curl -X POST https://mcp.paycraft.mobilebytesensei.com/ \
  -H "Authorization: Bearer $PAYCRAFT_KEY" \
  -H "content-type: application/json" \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'
```

`initialize`, `tools/list`, `tools/call` and `ping` are implemented. `GET` returns 405 — this server
never initiates messages, so it declines to hold open a stream that would only ever be idle.

## Tools

| Tool | Effect | Scope |
|---|---|---|
| `paycraft_adopt` | **START HERE for a fresh app** — the end-to-end playbook (backend tool order + client SDK integration) so any assistant can do the whole setup over MCP | none |
| `paycraft_apps` | **List the apps this key reaches** — start here with an account key | `apps:read` |
| `paycraft_create_app` | **Creates an app** and returns its publishable key | `apps:write` |
| `paycraft_attach_provider` | **Attaches a provider credential the account already holds** | `providers:write` |
| `paycraft_readiness` | Provider readiness, per mode, with manual steps | `readiness:read` |
| `paycraft_tenant` | Plan, limits, and the key's own scopes | `tenant:read` |
| `paycraft_products` | List the catalogue | `products:read` |
| `paycraft_product` | One product with pricing | `products:read` |
| `paycraft_providers` | Connected providers | `providers:read` |
| `paycraft_sync_report` | Drift report — what a sync would do | `products:read` |
| `paycraft_sync_run` | **Runs the sync drain** | `products:sync` |
| `paycraft_create_product` | **Adds a product to the catalogue** | `products:write` |
| `paycraft_update_product` | **Changes named product fields** (merge-safe; `trial_per_platform:null` clears) | `products:write` |
| `paycraft_set_product_pricing` | **Sets a product's per-country prices** (upsert; does not reach a store) | `products:write` |
| `paycraft_sync_product` | **Syncs one product** | `products:sync` |
| `paycraft_retire_product` | **Stops sales at the live stores**, then deactivates the row | `products:write` |
| `paycraft_sync_events` | Per-provider events for a run | `products:read` |
| `paycraft_subscribers` | Subscription records | `subscribers:read` |
| `paycraft_entitlements` | Canonical entitlement state | `subscribers:read` |
| `paycraft_coupons` | Discount codes | `coupons:read` |
| `paycraft_create_coupon` | Create or update a coupon code (percent_off, skus, max_redemptions, redeem_by) | `products:write` |
| `paycraft_paywall` | Paywall configuration | `paywall:read` |
| `paycraft_paywall_apply_template` | **Applies a gallery template to the draft** | `paywall:write` |
| `paycraft_paywall_save_workflow` | **Saves the draft workflow tree** | `paywall:write` |
| `paycraft_paywall_update_copy` | **Changes named copy fields** (merged server-side; unknown keys refused; live) | `paywall:write` |
| `paycraft_razorpay_webhook_ensure` | Creates or repairs the Razorpay webhook in test and live | `providers:write` |
| `paycraft_set_site_url` | Sets the app's website, where a hosted checkout returns the buyer | `paywall:write` |
| `paycraft_paywall_add_product` | Adds a product's card to the draft tree; `publish:true` also publishes | `paywall:write` |
| `paycraft_paywall_publish` | **Publishes the draft** — buyers see it | `paywall:write` |
| `paycraft_sandbox_event` | **Drives the built-in test provider** through the lifecycle (purchase / renew / trial_end / payment_failed / cancel / refund / dispute) — no money moves | `subscribers:write` |
| `paycraft_onboarding_state` | Onboarding steps + evidence for the app | `onboarding:read` |
| `paycraft_onboarding_record` | **Records one step** (`passed`/`failed` need evidence; `blocked` needs a reason) | `onboarding:write` |
| `paycraft_store_readiness` | Are the store products sellable (asked of the stores) | `products:read` |
| `paycraft_webhooks` | Inbound webhook deliveries | `webhooks:read` |
| `paycraft_audit` | Audit trail | `audit:read` |
| `paycraft_attempts` | Purchase attempts, filterable by state / stage / provider / country / mode / window / correlation / buyer email | `subscribers:read` |
| `paycraft_attempt` | One attempt and its `attempt_events` timeline (each failure's stage, class, code, message) | `subscribers:read` |
| `paycraft_payment_health` | Failure rate by stage / provider / country, abandon rate by step, paid-not-granted, resume-reminder reach | `subscribers:read` |
| `paycraft_funnel` | 4-stage paywall funnel by distinct buyers, with country / provider splits | `subscribers:read` |

The two write tools are annotated `destructiveHint: true`, so clients that surface the distinction
will flag them before running.

## Onboarding a fresh app, end to end

Call **`paycraft_adopt`** first and follow what it returns — it is the authoritative playbook (the
backend sequence below AND the client-SDK integration for your platform), the same setup the
`/idea-paycraft` coding-agent command drives, so a Claude Desktop user with only this MCP gets the
whole thing. The backend sequence it prescribes:

One credential for the whole sequence — the account's `pcsk_` key. Nothing else is needed and no
provider secret ever travels.

```
1. paycraft_apps                      → learn which apps this key reaches
2. paycraft_create_app                → the new app + its publishable pk_ key
3. paycraft_attach_provider           → once per provider (stripe, google_play, app_store, …)
4. paycraft_create_product            → once per tier (weekly / monthly / quarterly / annual)
5. paycraft_set_product_pricing       → per-country prices for each product
6. paycraft_sync_product              → push each to its providers
7. paycraft_readiness                 → what still needs a human
```

Every step is idempotent, so an interrupted chain is safe to re-run: step 2 returns the existing
app with `created: false`, step 4 refuses a duplicate SKU unless you pass `upsert`, and step 5
upserts per locale.

**A product write reaches the stores in the same call.** Creating a product, changing it, or setting
its prices pushes it to every connected provider and returns `sync` with each provider's verdict;
`synced` is true only when none failed. Step 6 remains for a retry or a single provider.

### Credentials are added once, by a human, in the dashboard

`paycraft_attach_provider` takes an `account_id`, never a key. Provider secrets live encrypted in
the account's `provider_accounts` row and are read only server-side by the sync; the API refuses a
body containing `secret`/`api_key`/`credential` outright. So the first app on a new Stripe account
still needs someone to paste that credential into the dashboard once — every app after it just
attaches, and the secret never enters an API call, a log, or an assistant's context.

Omit `account_id` to take the account's default connection for that provider. With several and no
default, the tool refuses and lists the candidates rather than guessing which account to bill
through.

### What step 7 cannot do for you

Both native stores flip test-readiness only after a REAL sandbox purchase, and expose no API to set
or check it. `paycraft_readiness` reports that as an ordered `manual_steps` list. A chain that
reported itself complete without it would be asserting a purchase nobody made.

## How it stays safe

**Tools call the REST handlers, not the database.** Authentication, scope enforcement, tenant
filtering, pagination clamping and the confirm-count gate all live in those handlers. A second
implementation would have to stay in step with them forever, and the half that drifted would be the
half deciding who reads whose billing data. Connecting an assistant therefore grants nothing its key
did not already allow.

**Give it a read-only key.** Grant only read scopes and the write tools refuse with a clear message.
The safest assistant is one that cannot spend money.

**Writes still ask twice.** `paycraft_sync_run` requires the count from `paycraft_sync_report`. An
agent cannot bulk-write to live providers on a set nobody looked at.

**Everything is attributable.** Actions land in the audit trail as `actor_type=api_key` with the key
id — readable through `paycraft_audit`.

## Payment attempts — asking why money did not arrive

Every purchase is a **payment attempt** with one id from the SDK through checkout, the provider, the webhook
and the entitlement grant. Four read tools expose them; each calls the `/v1` route of the same name
(`/v1/attempts`, `/v1/attempts/{id}`, `/v1/payment-health`, `/v1/funnel`), so an agent sees exactly what the
dashboard's Analytics ▸ Payment health and subscriber timeline show — and the dashboard AI answers attempt
questions through these same tool rows.

- No tool returns who a buyer is: attempts carry no email, hash or provider id. `paycraft_attempts user=<email>`
  finds one buyer's attempts by matching the hash server-side; the email is never stored or echoed.
- `paycraft_payment_health` and `paycraft_funnel` take `since` / `until` (default the last 30 days) and `mode`
  (`live` by default). A window older than the plan's analytics retention is shortened, and the response's
  `window.capped` says so rather than returning a quiet zero.
- An attempt is `exact` when the SDK named it and `inferred` when PayCraft stitched an older writer's row to it
  by the provider's own key; `correlation` filters on that.

**Worked example — "why did yesterday's revenue drop?"**

1. `paycraft_payment_health since=2026-11-24 until=2026-11-25` → `byProvider` shows stripe failing 41% (it was
   ~6% the week before, `since=2026-11-17 until=2026-11-24`), `byStage` puts nearly all of it at `provider`,
   and `byCountry` concentrates it in `IN`.
2. `paycraft_attempts state=failed provider=stripe country=IN since=2026-11-24 until=2026-11-25` →
   `pagination.total` is the count; the rows carry `error_class` / `error_code` (e.g. `authentication_required`).
3. `paycraft_attempt id=<one of them>` → the timeline shows checkout opened, the provider replied, and the
   failure's code and message — enough to tell a 3-D Secure / RBI mandate problem from a card decline.
4. `paycraft_funnel` over the same two windows confirms whether fewer buyers even reached checkout (a paywall or
   traffic problem) or the same number reached it and failed there (a payment problem).

**`paycraft_analytics` — the whole picture in one call** (`/v1/analytics`). The Analytics page's joined report
under one filter set: the paywall funnel with Paid = purchases the providers confirmed, Payment health (failures by
stage and by reason — `product_not_found`, `not_from_play`, `query_<n>`, …), and the app's GA4 behaviour for its own
data streams (funnel by users, by platform / country / app version, users per day). Takes `days` (7 / 30 / 90),
`platform`, `country` (ISO alpha-2), `app_version`, `plan` (SKU) and `mode`. GA4 is reported with a status —
`ok`, `not_connected` (connect it on Analytics), `not_set_up` (this server has no GA4 reader) or `error` with the
fix — never as zeros; filters a source cannot apply are listed (`ga4.notApplied`, `paycraft.paid_not_applied`,
`healthNotApplied`) so a number is never read as filtered when it is not. `/idea-paycraft-analytics` audits a
project from this report.

Every week PayCraft also writes one AI summary of these aggregates (never per-buyer rows) to the owner's alert
channels — see the `attempt-insights` function and `tenants.ai_insights_budget_usd`.

## What an assistant cannot do

**Google Play and App Store test mode cannot be enabled by any tool.** Neither store exposes an API
for it. Those readiness rows carry ordered `manual_steps` for a person with a device, and turn green
only when a real sandbox purchase reaches PayCraft.

A good assistant relays those steps. It should never claim to have completed them — and the server
tells it so in the `instructions` returned at `initialize`.

## Good first questions

Once connected, these exercise the tools naturally:

- *"Can we take test payments yet? What's blocking anything that isn't ready?"*
- *"Show me what a product sync would change before we run it."*
- *"Did any webhooks fail in the last day, and why?"*
- *"Is a.customer@example.com's subscription active, and does their entitlement agree?"*
- *"Why did Stripe payments from India fail yesterday?"* (`paycraft_payment_health` → `paycraft_attempts`)

The last one is worth understanding: a subscription is what a provider bills, an entitlement is what
PayCraft grants. They disagree during grace periods and refunds, and the entitlement is the one your
app should trust.
