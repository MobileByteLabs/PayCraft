// The PayCraft adoption playbook — THE single source of truth an AI assistant follows to wire
// billing into an app end to end, over MCP alone.
//
// WHY THIS EXISTS. The full setup used to live in a Claude Code slash command (`/idea-paycraft`),
// which only a coding agent with repo access could run. A Claude Desktop user connected to the
// PayCraft MCP had the backend tools but no authoritative guide tying them together — and nothing at
// all for the client-SDK half. This module is served by the `paycraft_adopt` MCP tool, so ANY
// connected assistant (Desktop, Cursor, Claude Code) is driven through the whole thing.
//
// SINGLE SOURCE OF TRUTH. `ADOPT_STEPS` is the one backend sequence. It is consumed by the tool here
// AND asserted by `__tests__/lib/adopt-guide.test.ts`, which fails CI if a step names a tool that is
// not registered in `MCP_TOOLS`, or if `docs/MCP_SERVER.md`'s onboarding list drifts from it. So
// "whenever we touch a tool, the guide stays in step" is mechanical, not a promise.

/** One backend step of the end-to-end setup. `tool` MUST be a registered `MCP_TOOLS` name. */
export interface AdoptStep {
  tool: string
  why: string
}

/**
 * The backend setup sequence, account `pcsk_` key only — no provider secret ever travels (those are
 * pasted once by a human in the dashboard; `paycraft_attach_provider` takes an `account_id`, never a
 * key). Every step is idempotent, so an interrupted chain is safe to re-run.
 */
export const ADOPT_STEPS: AdoptStep[] = [
  { tool: "paycraft_apps", why: "Learn which apps this key reaches. An account key reaches several; an app key, one." },
  { tool: "paycraft_create_app", why: "Create the app (idempotent — returns the existing one with created:false) and get its publishable pk_ key." },
  { tool: "paycraft_attach_provider", why: "Attach each provider the account already holds (stripe, razorpay, google_play, app_store, …). Secrets are added once by a human in the dashboard." },
  { tool: "paycraft_create_product", why: "Add one product per tier (weekly / monthly / quarterly / annual / lifetime). SKUs are lowercase kebab-case." },
  { tool: "paycraft_set_product_pricing", why: "Set per-country prices for each product. A product write also pushes to connected providers in the same call." },
  { tool: "paycraft_sync_product", why: "Push each product to its providers (retry / single-provider; the writes above already synced)." },
  { tool: "paycraft_paywall_add_product", why: "Put each product's card on the paywall tree so it is actually sellable — a product with no package card is invisible." },
  { tool: "paycraft_paywall_publish", why: "Publish the draft paywall — buyers see it." },
  { tool: "paycraft_set_site_url", why: "Set the app's website, where a hosted (web) checkout returns the buyer." },
  { tool: "paycraft_readiness", why: "See what still needs a human. Google Play / App Store test mode turns green only after a REAL sandbox purchase — relay those manual_steps, never claim to have done them." },
  { tool: "paycraft_sandbox_event", why: "Exercise the whole lifecycle with the built-in test provider before a real charge — purchase, renew, trial_end, payment_failed, cancel, refund, dispute. No money moves." },
]

/** The canonical one-line client boot. Kept in sync with PayCraft.initialize by the guide test. */
export const CLIENT_INIT_LINE = `PayCraft.initialize(apiKey = "pk_live_…", testApiKey = "pk_test_…")`

/**
 * The full playbook the `paycraft_adopt` tool returns. `platform` tailors the client half; the
 * backend half is identical for every platform (the backend does not care who is calling it).
 */
export function buildAdoptGuide(platform?: string): string {
  const p = (platform ?? "").toLowerCase()
  const backend = ADOPT_STEPS.map((s, i) => `${i + 1}. \`${s.tool}\` — ${s.why}`).join("\n")
  return [
    "# Adopt PayCraft — end to end, over MCP",
    "",
    "PayCraft is self-hosted, multi-provider subscription billing. The app talks ONLY to PayCraft",
    "(→ Supabase, the source of truth); payment providers sync in by webhook. You wire billing in two",
    "halves: the BACKEND catalogue/providers/paywall (the MCP tools below, which you can run now), and",
    "the CLIENT SDK in the app's code (which you, the assistant, add to the repo you are working in).",
    "",
    "## 1. Backend — run these MCP tools in order",
    "",
    "One credential for the whole sequence: the account's `pcsk_` key. No provider secret ever travels.",
    "Every step is idempotent, so a re-run is safe.",
    "",
    backend,
    "",
    "A provider's first credential on a NEW account is pasted once by a human in the dashboard",
    "(Settings → Providers). `paycraft_attach_provider` then references it by `account_id` — the API",
    "refuses any body carrying a `secret`/`api_key`/`credential`.",
    "",
    "## 2. Client — add the SDK to the app",
    "",
    clientHalf(p),
    "",
    "## 3. Test before you charge anyone — the sandbox",
    "",
    "A DEBUG build resolves test mode on its own (`PayCraft.mode` → Test; release → Live). In test mode",
    "the paywall shows a \"TEST MODE — sandbox only, no real charges\" banner and offers PayCraft's",
    "built-in **sandbox** provider, so you can walk a full purchase with no real money and no provider",
    "account attached yet. Drive the lifecycle server-side with `paycraft_sandbox_event` (purchase →",
    "renew → payment_failed → recover → cancel → refund → dispute). Then do ONE real sandbox purchase",
    "on each native store — that, and only that, flips their store-side test readiness.",
    "",
    "## 4. Confirm",
    "",
    "`paycraft_readiness` is the final check: every provider transactable, no `paywall_gaps`, and the",
    "store `manual_steps` either done (by a human) or clearly relayed. Never report a store green you",
    "could not verify — the server says so in the `initialize` instructions too.",
  ].join("\n")
}

function clientHalf(p: string): string {
  if (p === "web") {
    return [
      "This is a web app. Add `cmp-paycraft-web` and boot it with your publishable key:",
      "",
      "```js",
      'const pc = await PayCraftWeb.create({ apiKey: "pk_live_…" }) // a pk_test_ key / a debug build runs the sandbox',
      'pc.onEvent((name, params) => gtag("event", name, params))      // forward paywall events to your analytics',
      "```",
      "",
      "Render the checkout + exit survey from `cmp-paycraft-web-ui` (imported lazily). Gate premium on",
      "the entitlement PayCraft returns — never on a provider status directly.",
    ].join("\n")
  }
  // kmp / android / ios / desktop / unspecified — the KMP SDK
  return [
    "This is a Kotlin Multiplatform app (Android / iOS / desktop / web via Compose). Add the library",
    "and boot it with ONE line — products, providers, pricing and paywall styling come from the cloud:",
    "",
    "```kotlin",
    'implementation("io.github.mobilebytelabs:cmp-paycraft:VERSION")',
    "```",
    "```kotlin",
    `${CLIENT_INIT_LINE}`,
    "```",
    "",
    "The SDK owns test/live: a debug build resolves Test (and uses `testApiKey` if you pass one), a",
    "release build Live. Pass ONE `apiKey`; the `pk_test_`/`pk_live_` prefix is cosmetic. Render",
    "`PayCraftPaywallComposable` (or observe `PayCraft.paywallPresentation`), and gate features on the",
    "entitlement the SDK exposes — not on a provider's own status, which disagrees during grace and",
    "refunds. On Android a digital purchase routes through Google Play Billing and on iOS through",
    "StoreKit automatically (store policy); web/desktop use the hosted checkout.",
  ].join("\n")
}
