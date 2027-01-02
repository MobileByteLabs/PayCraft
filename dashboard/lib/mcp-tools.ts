import { GET as readinessGET } from "@/app/api/v1/readiness/route"
import { GET as platformStatusGET } from "@/app/api/v1/platform-status/route"
import { GET as revenueGET } from "@/app/api/v1/revenue/route"
import { GET as syncGET, POST as syncPOST } from "@/app/api/v1/sync/route"
import { GET as productsGET, POST as productsPOST } from "@/app/api/v1/products/route"
import { GET as productGET, PATCH as productPATCH } from "@/app/api/v1/products/[id]/route"
import { POST as productSyncPOST } from "@/app/api/v1/products/[id]/sync/route"
import { PUT as productPricingPUT } from "@/app/api/v1/products/[id]/pricing/route"
import { POST as productRetirePOST } from "@/app/api/v1/products/[id]/retire/route"
import { GET as providersGET, POST as providersPOST } from "@/app/api/v1/providers/route"
import { POST as razorpayWebhookPOST } from "@/app/api/v1/providers/razorpay/webhook/route"
import { GET as providerAccountsGET } from "@/app/api/v1/provider-accounts/route"
import { GET as appsGET, POST as appsPOST } from "@/app/api/v1/apps/route"
import { GET as subscribersGET } from "@/app/api/v1/subscribers/route"
import { GET as entitlementsGET } from "@/app/api/v1/entitlements/route"
import { GET as couponsGET, POST as couponsPOST } from "@/app/api/v1/coupons/route"
import { GET as paywallGET } from "@/app/api/v1/paywall/route"
import { GET as webhooksGET } from "@/app/api/v1/webhooks/route"
import { GET as auditGET } from "@/app/api/v1/audit/route"
import { GET as tenantGET, PATCH as tenantPATCH } from "@/app/api/v1/tenant/route"
import { GET as syncEventsGET } from "@/app/api/v1/sync/events/route"
import { PATCH as paywallPATCH } from "@/app/api/v1/paywall/route"
import { POST as paywallTemplatePOST } from "@/app/api/v1/paywall/templates/route"
import { PUT as paywallWorkflowPUT, POST as paywallPublishPOST } from "@/app/api/v1/paywall/workflow/route"
import { POST as paywallPackagePOST } from "@/app/api/v1/paywall/packages/route"
import { GET as onboardingGET, PATCH as onboardingPATCH } from "@/app/api/v1/onboarding/state/route"
import { GET as storeReadinessGET } from "@/app/api/v1/products/store-readiness/route"
import { GET as attemptsGET } from "@/app/api/v1/attempts/route"
import { GET as attemptGET } from "@/app/api/v1/attempts/[id]/route"
import { GET as paymentHealthGET } from "@/app/api/v1/payment-health/route"
import { GET as funnelGET } from "@/app/api/v1/funnel/route"
import { GET as analyticsGET } from "@/app/api/v1/analytics/route"
import { GET as securityGET, PUT as securityPUT } from "@/app/api/v1/security/route"
import { POST as sandboxEventPOST } from "@/app/api/v1/sandbox/events/route"
import type { SupabaseClient } from "@supabase/supabase-js"
import {
  analyticsResponse,
  attemptResponse,
  funnelResponse,
  listAttemptsResponse,
  paymentHealthResponse,
} from "@/lib/attempt-api"
import { paycraftGa4Account } from "@/lib/ga4"
import { ATTEMPT_STAGES, ATTEMPT_STATES } from "@/lib/attempts"
import { BLOCKED_REASONS, STATUSES } from "@/lib/onboarding-state"
import { buildAdoptGuide } from "@/lib/adopt-guide"

/**
 * MCP tools, defined as a thin mapping onto the REST handlers.
 *
 * Each tool INVOKES THE ROUTE HANDLER rather than re-querying the database. That is the whole design
 * decision here: authentication, scope enforcement, tenant filtering, pagination clamping and the
 * confirm-count gate all live in those handlers, and a second implementation would have to keep
 * every one of them in step forever. It would drift on the first fix applied to only one side — and
 * the half that drifted would be the half enforcing who may read whose billing data.
 *
 * So a tool call is: build a Request carrying the caller's own Authorization header, hand it to the
 * same function the REST API uses, and render the result. An agent gets exactly the permissions its
 * key carries, enforced by exactly the code that enforces them for curl.
 */

type Handler = (req: Request, ctx?: any) => Promise<Response>

export interface McpTool {
  name: string
  title: string
  description: string
  inputSchema: Record<string, unknown>
  /** Marks a tool that writes to live payment providers, for clients that surface the distinction. */
  destructive?: boolean
  invoke: (args: Record<string, any>, auth: string, origin: string) => Promise<Response>
  /**
   * Read tools whose route body is a shared lib function also expose it for a caller ALREADY authenticated
   * another way — e.g. a signed-in member whose tenant requireTenant() resolved. (The dashboard AI no longer uses
   * it: it calls `invoke` with a short-lived API key, lib/ai/chat-runtime.ts, so every tool is reachable.)
   * It runs the identical body on the identical request URL `invoke` would send, with the caller's own client
   * (RLS applies) in place of the API key's service client, so the chat and an MCP agent cannot disagree.
   */
  session?: (sb: SupabaseClient, tenantId: string, args: Record<string, any>) => Promise<Response>
}

/** Build a Request that looks to the handler exactly like the equivalent REST call. */
function call(
  handler: Handler,
  method: "GET" | "POST" | "PUT" | "PATCH",
  path: string,
  auth: string,
  origin: string,
  query?: Record<string, unknown>,
  body?: unknown,
  routeParams?: Record<string, string>,
): Promise<Response> {
  // `origin` MAY carry query params (the dispatcher puts `tenant_id` there so every tool forwards
  // it without each invoke having to remember). They must be copied explicitly: `new URL(path,
  // base)` keeps only the base's ORIGIN and silently drops its query, so appending to the origin
  // string alone would have looked right and sent nothing.
  const base = new URL(origin)
  const url = new URL(path, base.origin)
  base.searchParams.forEach((v, k) => url.searchParams.set(k, v))
  for (const [k, v] of Object.entries(query ?? {})) {
    if (v !== undefined && v !== null && v !== "") url.searchParams.set(k, String(v))
  }
  const req = new Request(url.toString(), {
    method,
    headers: {
      Authorization: auth,
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  })
  return routeParams ? handler(req, { params: routeParams }) : handler(req)
}

/**
 * Every tool takes an optional `tenant_id`.
 *
 * An APP-scoped token ignores it (naming a different app is refused), so single-app users never
 * need it. An ACCOUNT-scoped token (migration 150) reaches several apps and therefore REQUIRES it:
 * the API answers 400 `tenant_required` rather than picking one, so an agent is told which
 * question it failed to ask instead of acting on an arbitrary app. Use `paycraft_apps` to list
 * what the token reaches.
 */
const TENANT = {
  tenant_id: {
    type: "string",
    description:
      "Which app to act on. Required for account-scoped tokens (they reach several apps); " +
      "ignored by app-scoped tokens. List reachable apps with paycraft_apps.",
  },
}

const PAGING = {
  limit: { type: "integer", minimum: 1, maximum: 200, description: "Page size (default 50)." },
  offset: { type: "integer", minimum: 0, description: "Rows to skip." },
}

/**
 * The query an attempt tool sends: its own arguments WITHOUT `tenant_id`. The dispatcher already put the
 * tenant on the origin; dropping the argument here means a tool call can never name a second app beside it —
 * the route's requireApiKey sees exactly one tenant request, the one the dispatcher resolved.
 */
function ownArgs(a: Record<string, any>): Record<string, unknown> {
  const { tenant_id: _tenant, id: _id, ...rest } = a
  return rest
}

/** The request URL `call()` would build, for the in-process `session` path (tenant on it, as the API sees it). */
function sessionUrl(path: string, tenantId: string, query: Record<string, unknown>): URL {
  const url = new URL(path, "https://dashboard.paycraft.internal")
  url.searchParams.set("tenant_id", tenantId)
  for (const [k, v] of Object.entries(query)) {
    if (v !== undefined && v !== null && v !== "") url.searchParams.set(k, String(v))
  }
  return url
}

const attemptPath = (id: unknown) => `/api/v1/attempts/${encodeURIComponent(String(id ?? ""))}`

const WINDOW = {
  since: { type: "string", description: "Inclusive lower bound: a date or ISO-8601 instant. Default 30 days before until." },
  until: { type: "string", description: "Exclusive upper bound: a date or ISO-8601 instant. Default now." },
  mode: { type: "string", enum: ["live", "test"], description: "live (default) or test." },
}

const ATTEMPT_FILTER = {
  state: { type: "string", enum: [...ATTEMPT_STATES] },
  stage: { type: "string", enum: [...ATTEMPT_STAGES], description: "The stage the attempt failed at." },
  provider: { type: "string", description: "stripe | razorpay | google_play | app_store | paddle | … as stored." },
  country: { type: "string", description: "ISO 3166-1 alpha-2 country the attempt was made from." },
  correlation: {
    type: "string",
    enum: ["exact", "inferred"],
    description: "exact = the SDK named the attempt; inferred = stitched from the provider's own key.",
  },
  user: { type: "string", description: "The buyer's email; matched on the attempt's hash, never returned." },
  since: { type: "string", description: "Inclusive lower bound on started_at (date or ISO-8601)." },
  until: { type: "string", description: "Exclusive upper bound on started_at (date or ISO-8601)." },
  mode: { type: "string", enum: ["live", "test"] },
}

const obj = (props: Record<string, unknown>, required: string[] = []) => ({
  type: "object",
  properties: props,
  ...(required.length ? { required } : {}),
  additionalProperties: false,
})

export const MCP_TOOLS: McpTool[] = [
  {
    name: "paycraft_adopt",
    title: "Adopt PayCraft — end-to-end setup guide",
    description:
      "START HERE to wire subscription billing into an app end to end, over MCP alone. Returns the " +
      "authoritative playbook: the ordered BACKEND tool sequence (create_app → attach_provider → " +
      "products → pricing → paywall → publish → readiness) AND the CLIENT SDK integration for the " +
      "target platform, plus how to prove it with the built-in sandbox before charging anyone. This " +
      "is the same setup the `/idea-paycraft` coding-agent command drives — so a Claude Desktop user " +
      "with only this MCP gets the whole thing. Needs no scope; pass `platform` to tailor the client half.",
    inputSchema: obj({
      platform: {
        type: "string",
        enum: ["kmp", "android", "ios", "web", "desktop"],
        description: "Tailors the client-SDK half. Omit for KMP (Android/iOS/desktop via Compose), the default.",
      },
    }),
    invoke: (a) =>
      Promise.resolve(
        new Response(buildAdoptGuide(typeof a.platform === "string" ? a.platform : undefined), {
          status: 200,
          headers: { "content-type": "text/markdown" },
        }),
      ),
  },
  {
    name: "paycraft_readiness",
    title: "Provider readiness",
    description:
      "Whether every payment provider can transact, live and in test. Rows that need human work " +
      "carry ordered manual_steps — Google Play and App Store test mode cannot be enabled through " +
      "any API and turn green only after a real sandbox purchase. paywall_gaps lists active products " +
      "the PUBLISHED paywall tree has no package card for — sellable and invisible; fix with " +
      "paycraft_paywall_add_product (or paycraft_paywall_save_workflow + paycraft_paywall_publish). identity_enforcement shows off|warn|enforce " +
      "and would_refuse_7d — enforcing with a large count cuts unverified users off premium; see " +
      "paycraft_security. Start here when asked 'can we " +
      "test payments yet'. Requires scope readiness:read.",
    inputSchema: obj({ ...TENANT }),
    invoke: (_a, auth, origin) => call(readinessGET, "GET", "/api/v1/readiness", auth, origin),
  },
  {
    name: "paycraft_platform_status",
    title: "Per-platform reach",
    description:
      "Which PLATFORMS this app has reached, one row each — Android (Google Play), iOS/macOS (App Store), Web — " +
      "with a single reach verdict: live (connected + app published + products synced), connected (connected but " +
      "app unpublished or nothing synced yet), not_registered (no provider connected — carries `requirements`: the " +
      "exact credentials to supply and the page to connect them), or needs_attention (a connected credential is " +
      "rejected — the only 'failed' case). Use this to answer 'which platforms are set up and what does the rest " +
      "need?' — it reaches what it can and names the flow for the rest, never a blanket failure. Composes provider " +
      "readiness + public store-liveness + product sync. Requires readiness:read.",
    inputSchema: obj({ ...TENANT }),
    invoke: (_a, auth, origin) => call(platformStatusGET, "GET", "/api/v1/platform-status", auth, origin),
  },
  {
    name: "paycraft_revenue",
    title: "Revenue & lifecycle metrics",
    description:
      "Revenue and lifecycle rollup for a window (default 30 days): per-currency MRR (a current snapshot, " +
      "NOT summed across currencies and not historical), cohort trial→paid conversion (of trials that STARTED " +
      "in the window, how many converted), refund rate (refunded over the paid cohort touched in the window), " +
      "and failed-renewal recovery rate (of billing issues that reached an outcome, how many recovered). All " +
      "from real tables. Use for 'what's our MRR / trial conversion / refund rate / dunning recovery?'. " +
      "paycraft_analytics is the funnel + payment-health view; this is the money + retention view. Requires subscribers:read.",
    inputSchema: obj({ ...TENANT, days: { type: "integer", minimum: 1, maximum: 365, description: "Window length in days back from now. Default 30." } }),
    invoke: (a, auth, origin) =>
      call(revenueGET, "GET", `/api/v1/revenue${a.days ? `?days=${a.days}` : ""}`, auth, origin),
  },
  {
    name: "paycraft_security",
    title: "Identity enforcement",
    description:
      "Whether this app refuses devices whose sign-in it has not verified (off | warn | enforce), the date " +
      "warn turns into enforce, how many requests WOULD have been refused per surface in 7 and 30 days, and " +
      "active installs by SDK version (null = an SDK older than 3.1.0). Read before paycraft_security_set. " +
      "Requires security:read.",
    inputSchema: obj({ ...TENANT }),
    invoke: (_a, auth, origin) => call(securityGET, "GET", "/api/v1/security", auth, origin),
  },
  {
    name: "paycraft_security_set",
    title: "Set identity enforcement",
    description:
      "Sets off | warn | enforce, optionally enforce_after (warn only, ISO date; a past date means enforce now). Moving to enforce " +
      "(or a date) while would_refuse_7d > 0 returns 409 until confirm_would_refuse equals that number — read it with " +
      "paycraft_security first. Enforce removes premium from unverified devices. Requires security:write.",
    inputSchema: obj(
      {
        ...TENANT,
        mode: { type: "string", enum: ["off", "warn", "enforce"] },
        enforce_after: { type: "string", description: "ISO date; only with mode warn. A past date enforces now." },
        confirm_would_refuse: { type: "integer", description: "would_refuse_7d as read from paycraft_security." },
      },
      ["mode"],
    ),
    // Not a provider write, but it can take premium away from paying users — flagged like publish.
    destructive: true,
    invoke: (a, auth, origin) =>
      call(securityPUT, "PUT", "/api/v1/security", auth, origin, undefined, {
        mode: a.mode,
        enforce_after: a.enforce_after,
        confirm_would_refuse: a.confirm_would_refuse,
      }),
  },
  {
    name: "paycraft_tenant",
    title: "Tenant and key info",
    description:
      "The account this key belongs to: plan, subscriber limit, and the calling key's own scopes. " +
      "Useful first call to discover what this credential is permitted to do. Requires tenant:read.",
    inputSchema: obj({ ...TENANT }),
    invoke: (_a, auth, origin) => call(tenantGET, "GET", "/api/v1/tenant", auth, origin),
  },
  {
    name: "paycraft_razorpay_webhook_ensure",
    title: "Check and repair the Razorpay webhook",
    description:
      "Makes sure the app's Razorpay account sends PayCraft every event it acts on, in test and live: creates the " +
      "webhook when missing, and repairs one that is inactive or missing events (status repaired). Use when a " +
      "Razorpay payment succeeded but no webhook arrived. Returns the result per mode with key_id and a " +
      "secret_fingerprint (a short one-way hash): two apps on the same key_id must show the same fingerprint, " +
      "or one of them cannot verify the shared webhook. Never returns a credential. " +
      "Requires providers:write.",
    inputSchema: obj({ ...TENANT }),
    destructive: true,
    invoke: (_a, auth, origin) => call(razorpayWebhookPOST, "POST", "/api/v1/providers/razorpay/webhook", auth, origin),
  },
  {
    name: "paycraft_set_site_url",
    title: "Set the app's website",
    description:
      "Sets the app's own website (https). After a hosted checkout the buyer is returned there by itself, and a " +
      "return_url on that site is followed without a click; any other address stays a link the buyer presses. " +
      "Send null to clear it. Requires paywall:write.",
    inputSchema: obj({ ...TENANT, site_url: { type: ["string", "null"], description: "https URL of the app's site, or null." } }, ["site_url"]),
    invoke: (a, auth, origin) => call(tenantPATCH, "PATCH", "/api/v1/tenant", auth, origin, undefined, { site_url: a.site_url }),
  },
  {
    name: "paycraft_products",
    title: "List products",
    description:
      "The product catalogue with each provider's synced ids, so one call answers whether a product " +
      "landed at Stripe, Play and the App Store. Requires products:read.",
    inputSchema: obj({ ...TENANT, sku: { type: "string" }, type: { type: "string" }, ...PAGING }),
    invoke: (a, auth, origin) => call(productsGET, "GET", "/api/v1/products", auth, origin, a),
  },
  {
    name: "paycraft_product",
    title: "Get one product",
    description: "One product with its per-currency pricing rows. Requires products:read.",
    inputSchema: obj({ ...TENANT, id: { type: "string", description: "Product UUID." } }, ["id"]),
    invoke: (a, auth, origin) =>
      call(productGET, "GET", `/api/v1/products/${a.id}`, auth, origin, undefined, undefined, {
        id: String(a.id),
      }),
  },
  {
    name: "paycraft_providers",
    title: "List provider connections",
    description:
      "Connected providers and their payment-link maps. Never credentials — no endpoint returns a " +
      "provider secret. An EMPTY link map is not a broken provider: a link map holds only reusable " +
      "static links. A Razorpay SUBSCRIPTION never has one (Razorpay binds each subscription to one " +
      "buyer), so it is created per buyer by POST checkout-initiate {sku, provider:\"razorpay\", " +
      "currency:\"INR\", customer:{email}, return_url}, which returns the pay page url. Whether a plan " +
      "can be sold through Razorpay is its razorpay_plan_id_by_currency in paycraft_products. " +
      "Requires providers:read.",
    inputSchema: obj({ ...TENANT, provider: { type: "string" }, ...PAGING }),
    invoke: (a, auth, origin) => call(providersGET, "GET", "/api/v1/providers", auth, origin, a),
  },
  {
    name: "paycraft_sync_report",
    title: "Drift report (read-only)",
    description:
      "What a sync WOULD change, plus the confirm_count that paycraft_sync_run requires. Always call " +
      "this before running a sync — the count is how the API knows you acted on a set someone saw. " +
      "Requires products:read.",
    inputSchema: obj({ ...TENANT }),
    invoke: (_a, auth, origin) => call(syncGET, "GET", "/api/v1/sync", auth, origin),
  },
  {
    name: "paycraft_sync_run",
    title: "Run the sync drain (writes to live providers)",
    description:
      "BULK-WRITES to live payment providers: creates and updates products, prices, payment links " +
      "and subscription plans in every configured mode. Requires confirm_count from " +
      "paycraft_sync_report; a mismatch returns 409 rather than proceeding. A 200 does not mean " +
      "every provider succeeded — read the skipped and failed arrays. Requires products:sync.",
    inputSchema: obj(
      { ...TENANT,
        confirm_count: {
          type: "integer",
          minimum: 0,
          description: "Must equal confirm_count from paycraft_sync_report.",
        },
      },
      ["confirm_count"],
    ),
    destructive: true,
    invoke: (a, auth, origin) =>
      call(syncPOST, "POST", "/api/v1/sync", auth, origin, undefined, {
        confirm_count: a.confirm_count,
      }),
  },
  {
    name: "paycraft_create_product",
    title: "Create a catalogue product",
    description:
      "Adds a product to the catalogue. This is the CREATE half of onboarding: without it a fresh " +
      "app could only be given a catalogue by calling the database directly, which is how the " +
      "product set ends up outside the API's scopes and audit log. Refuses a SKU that already " +
      "exists (409) unless upsert:true, because the underlying write is an upsert on (tenant, sku) " +
      "and a live SKU may already be synced to three storefronts. The product is pushed to every connected " +
      "provider in the same call — read `sync` for each provider's verdict. Requires products:write.",
    inputSchema: obj(
      {
        ...TENANT,
        sku: { type: "string", pattern: "^[a-z0-9]+(-[a-z0-9]+)*$", minLength: 2, maxLength: 64, description: "Stable catalogue id, unique per app. Immutable afterwards. Lowercase kebab-case, 2-64 characters (e.g. pro-monthly, pro-annual, coins-100) — the naming convention PayCraft enforces. Store product ids are separate fields." },
        display_name: { type: "string", description: "Customer-facing name, e.g. \"Cappy Weekly\"." },
        interval: {
          type: "string",
          enum: ["week", "month", "quarter", "semiannual", "year"],
          description: "Billing cadence. Required for a subscription.",
        },
        type: { type: "string", enum: ["subscription", "one_time", "consumable"], description: "Default: subscription." },
        grant_quantity: { type: "integer", minimum: 0, description: "Units ONE purchase grants (e.g. 550 Ripples). REQUIRED and > 0 for type:consumable — a consumable granting 0 takes the money, is consumed at the store so it cannot be bought again for free, and credits nothing. Ignored for other types." },
        grant_sku: { type: ["string", "null"], description: "The CURRENCY this product credits, when that is not the product itself. null (default) = its own sku. Give every pack size of one currency the SAME value (e.g. three Ripples packs all grant_sku 'ripples') or their balances will not add up — a user who buys the big pack sees coins that do not combine with the small one." },
        access_duration_hours: { type: ["integer", "null"], minimum: 1, description: "TIMED ACCESS PASS: hours of premium one purchase grants, then it lapses. ONLY on type:one_time. A day pass = type:one_time, access_duration_hours:24; a weekend pass = 48. null (the default) on a one_time = LIFETIME premium. Stacking extends (buy two 24h passes = 48h). This is how to add a day/weekend/N-hour pass." },
        daily_earn_cap: { type: ["integer", "null"], minimum: 1, description: "Max units this sku may be credited by IN-APP ACTIVITY (reason=activity) per user per UTC day. null (default) DISABLES activity earning. Activity earns are client-asserted — no server can observe a focus session — so this ceiling is the only thing bounding what a modified client can mint. Enable deliberately." },
        ad_reward_quantity: { type: ["integer", "null"], minimum: 1, description: "Units credited per VERIFIED rewarded-ad view (reason=ad_reward). null (default) disables ad rewards. Deliberately NOT read from the ad network's callback: its reward_amount is set in the ad console, outside this system, so trusting it would let that console price your currency." },
        daily_ad_reward_cap: { type: ["integer", "null"], minimum: 1, description: "Max units creditable by ad_reward per user per UTC day. null = uncapped, which is only safe if the ad network's own frequency capping is trusted to be the limit." },
        base_price_cents: { type: "integer", minimum: 0, description: "Reference price in MINOR units. Per-country prices go through paycraft_set_product_pricing." },
        base_currency: { type: "string", description: "ISO 4217 for base_price_cents. Default USD." },
        trial_enabled: { type: "boolean" },
        trial_duration_days: { type: "integer", minimum: 0, maximum: 365, description: "Free-trial length applied to every platform." },
        trial_per_platform: {
          type: ["object", "null"],
          description:
            "PER-PLATFORM trial override ({android,ios,web,desktop} -> days). It BEATS " +
            "trial_duration_days whenever non-empty, so a stale entry makes the product serve a " +
            "trial length its own catalogue disowns. Send null to clear it.",
        },
        active: { type: "boolean", description: "Stop SELLING with paycraft_retire_product instead — it stops the storefronts first." },
        display_order: { type: "integer" },
        pricing_mode: { type: "string", enum: ["auto", "global", "manual"] },
        discount_percent: { type: "integer", minimum: 0, maximum: 100 },
        upsert: { type: "boolean", description: "Update the product if this SKU already exists, instead of 409." },
      },
      ["sku", "display_name"],
    ),
    invoke: (a, auth, origin) => {
      const { tenant_id: _t, ...body } = a
      return call(productsPOST, "POST", "/api/v1/products", auth, origin, undefined, body)
    },
  },
  {
    name: "paycraft_update_product",
    title: "Update a product's catalogue fields",
    description:
      "Changes named fields on one product and leaves everything else exactly as it was. The " +
      "underlying upsert overwrites twenty columns, so this reads the current row and merges " +
      "server-side; store ids are preserved rather than nulled. sku is immutable (it is the " +
      "conflict key — changing it would create a SECOND product and leave this one sellable). " +
      "Send trial_per_platform:null to clear a per-platform trial override. The change is pushed to every " +
      "connected provider in the same call — read `sync` for each provider's verdict. Requires products:write.",
    inputSchema: obj(
      {
        ...TENANT,
        id: { type: "string", description: "Product UUID." },
        display_name: { type: "string", description: "Customer-facing name, e.g. \"Cappy Weekly\"." },
        interval: {
          type: "string",
          enum: ["week", "month", "quarter", "semiannual", "year"],
          description: "Billing cadence. Required for a subscription.",
        },
        type: { type: "string", enum: ["subscription", "one_time", "consumable"], description: "Default: subscription." },
        grant_quantity: { type: "integer", minimum: 0, description: "Units ONE purchase grants (e.g. 550 Ripples). REQUIRED and > 0 for type:consumable — a consumable granting 0 takes the money, is consumed at the store so it cannot be bought again for free, and credits nothing. Ignored for other types." },
        access_duration_hours: { type: ["integer", "null"], minimum: 1, description: "TIMED ACCESS PASS: hours of premium one purchase grants (type:one_time only). null = lifetime. Set it to turn a one_time into a day/weekend/N-hour pass; stacking extends." },
        base_price_cents: { type: "integer", minimum: 0, description: "Reference price in MINOR units. Per-country prices go through paycraft_set_product_pricing." },
        base_currency: { type: "string", description: "ISO 4217 for base_price_cents. Default USD." },
        trial_enabled: { type: "boolean" },
        trial_duration_days: { type: "integer", minimum: 0, maximum: 365, description: "Free-trial length applied to every platform." },
        trial_per_platform: {
          type: ["object", "null"],
          description:
            "PER-PLATFORM trial override ({android,ios,web,desktop} -> days). It BEATS " +
            "trial_duration_days whenever non-empty, so a stale entry makes the product serve a " +
            "trial length its own catalogue disowns. Send null to clear it.",
        },
        active: { type: "boolean", description: "Stop SELLING with paycraft_retire_product instead — it stops the storefronts first." },
        display_order: { type: "integer" },
        pricing_mode: { type: "string", enum: ["auto", "global", "manual"] },
        discount_percent: { type: "integer", minimum: 0, maximum: 100 },
      },
      ["id"],
    ),
    invoke: (a, auth, origin) => {
      const { tenant_id: _t, id, ...body } = a
      return call(productPATCH, "PATCH", `/api/v1/products/${id}`, auth, origin, undefined, body, {
        id: String(id),
      })
    },
  },
  {
    name: "paycraft_sandbox_event",
    title: "Fire a sandbox event at a test subscriber",
    description:
      "The PayCraft sandbox: a built-in test provider that needs no provider account. Makes something happen " +
      "to a TEST subscriber right now instead of waiting for a provider: `purchase` (outcome paid or failed) " +
      "starts a plan, pack or one-time product; `renew`, `trial_end`, `payment_failed`, `cancel` (at period " +
      "end) and `expire` move a sandbox subscription; `refund`, `dispute` and `dispute_won` act on a purchase " +
      "(pass the purchase_id a paid purchase returned — a pack's units move; a subscription's access is NOT " +
      "changed by a refund, as with every provider). `advance` moves the clock: the subscriber's dates go back by " +
      "`days` and whatever came due happens in order (a trial converts, periods renew, a cancelled plan ends). " +
      "`reset` removes EVERY sandbox subscriber, entitlement, unit and attempt of the app (no email needed; " +
      "sandbox rows only). Events go through the same handlers real webhooks use, " +
      "so the app sees what it would in production. Test mode only — it proves PayCraft and the app's " +
      "integration, not a provider's own behaviour. Requires subscribers:write.",
    inputSchema: obj(
      {
        ...TENANT,
        action: { type: "string", enum: ["purchase", "renew", "trial_end", "payment_failed", "cancel", "expire", "advance", "refund", "dispute", "dispute_won", "reset"] },
        email: { type: "string", description: "The test subscriber. Not needed for reset." },
        days: { type: "integer", minimum: 1, maximum: 3660, description: "advance: how far to move the clock." },
        sku: { type: "string", description: "purchase: the product to buy." },
        outcome: { type: "string", enum: ["paid", "failed"], description: "purchase: default paid." },
        purchase_id: { type: "string", description: "refund / dispute / dispute_won: the `purchase_id` of a paid sandbox purchase." },
        percent: { type: "integer", minimum: 1, maximum: 100, description: "refund: share refunded, default 100." },
      },
      ["action"],
    ),
    invoke: (a, auth, origin) => {
      const { tenant_id: _t, ...body } = a
      return call(sandboxEventPOST, "POST", "/api/v1/sandbox/events", auth, origin, undefined, body)
    },
  },
  {
    name: "paycraft_apps",
    title: "List the apps this key reaches",
    description:
      "Every app the calling key can act on, with the one currently selected. START HERE with an " +
      "account-scoped key: every other tool needs a tenant_id, and before this existed the only " +
      "way to learn one was to trigger the tenant_required error and read the ids out of its " +
      "message. Requires apps:read.",
    inputSchema: obj({ ...TENANT }),
    invoke: (_a, auth, origin) => call(appsGET, "GET", "/api/v1/apps", auth, origin),
  },
  {
    name: "paycraft_create_app",
    title: "Create an app (account-scoped keys only)",
    description:
      "Provisions a new app under this account and returns its PUBLISHABLE key (pk_…, the one " +
      "that ships in the client). Idempotent per (account, app_name) — re-running returns the " +
      "existing app with created:false, so an interrupted onboarding chain is safe to retry. " +
      "Refused for an app-scoped key: creating siblings is account-level reach. Requires apps:write.",
    inputSchema: obj(
      {
        ...TENANT,
        app_name: { type: "string", description: "Display name, e.g. \"Cappy\"." },
        app_identifier: {
          type: "string",
          description:
            "The app's STABLE id (Android applicationId / iOS bundle id, e.g. com.acme.app). " +
            "Strongly recommended: it is the key reuse matches on, so passing it makes re-runs " +
            "exact instead of depending on the display name, which drifts in case and wording.",
        },
      },
      ["app_name"],
    ),
    invoke: (a, auth, origin) => {
      const { tenant_id: _t, ...body } = a
      return call(appsPOST, "POST", "/api/v1/apps", auth, origin, undefined, body)
    },
  },
  {
    name: "paycraft_provider_accounts",
    title: "List attachable provider credentials",
    description:
      "The provider credentials this app CAN attach to, with which one is default and whether each " +
      "is already wired here. Call this before paycraft_attach_provider so 'connect Stripe' has an " +
      "answer to 'which Stripe?' — otherwise the only way to see the candidates is to attempt an " +
      "attach and read them out of the 400. Credentials are masked to has_credential; no endpoint " +
      "returns a provider secret. Empty means the account holds no connection for that provider — " +
      "someone must add it in the dashboard first, which is the one onboarding step no API does. " +
      "Requires providers:read.",
    inputSchema: obj({ ...TENANT, provider: { type: "string", description: "Filter, e.g. stripe. Omit for all." } }),
    invoke: (a, auth, origin) =>
      call(providerAccountsGET, "GET", "/api/v1/provider-accounts", auth, origin, a),
  },
  {
    name: "paycraft_attach_provider",
    title: "Attach a payment provider to this app",
    description:
      "Points the app at a provider credential the ACCOUNT already holds. NO SECRET TRAVELS: you " +
      "name an account_id (or omit it to take the account's default connection), never a key — " +
      "provider secrets stay encrypted server-side and are read only by the sync. Credentials are " +
      "added once, in the dashboard; every app thereafter just attaches. Attaching selects a " +
      "credential, it does not prove the provider can transact — read paycraft_readiness after. " +
      "Requires providers:write.",
    inputSchema: obj(
      {
        ...TENANT,
        provider: {
          type: "string",
          description: "stripe | razorpay | google_play | app_store | paddle | lemonsqueezy | paypal | paystack | flutterwave | cashfree | midtrans | btcpay",
        },
        account_id: { type: "string", description: "Which account connection to use. Omit for the account's default." },
        package_name: { type: "string", description: "google_play only — this APP's Android package." },
        bundle_id: { type: "string", description: "app_store only — this APP's iOS bundle id." },
      },
      ["provider"],
    ),
    invoke: (a, auth, origin) => {
      const { tenant_id: _t, ...body } = a
      return call(providersPOST, "POST", "/api/v1/providers", auth, origin, undefined, body)
    },
  },
  {
    name: "paycraft_set_product_pricing",
    title: "Set a product's per-locale prices",
    description:
      "Writes this product's per-country prices. UPSERT per locale: an omitted locale keeps its " +
      "current price, so this can never silently un-price a live region. The new prices are pushed " +
      "to every connected provider in the same call — read `sync` for each provider's verdict. " +
      "A product with no rows here syncs with its base currency ALONE, which is how a subscription " +
      "reaches Google Play priced in one region and is unbuyable everywhere else. Requires " +
      "products:write.",
    inputSchema: obj(
      {
        ...TENANT,
        id: { type: "string", description: "Product UUID." },
        rows: {
          type: "array",
          minItems: 1,
          maxItems: 64,
          description:
            "One row per country. amount_cents is MINOR units (₹89.99 → 8999). Zero-decimal " +
            "currencies (JPY, KRW, …) are refused: the minor-unit convention is ambiguous for them " +
            "and a 100x error here becomes a live store price.",
          items: {
            type: "object",
            properties: {
              locale: { type: "string", description: "ISO 3166-1 alpha-2 country, e.g. IN." },
              currency: { type: "string", description: "ISO 4217, e.g. INR." },
              amount_cents: { type: "integer", minimum: 1 },
            },
            required: ["locale", "currency", "amount_cents"],
          },
        },
      },
      ["id", "rows"],
    ),
    // Not `destructive`: this writes PayCraft's own catalogue, never a payment provider. The
    // destructive flag is reserved for tools that reach a live store, so marking this one would
    // blunt the signal on the tool that actually charges people.
    invoke: (a, auth, origin) =>
      call(
        productPricingPUT,
        "PUT",
        `/api/v1/products/${a.id}/pricing`,
        auth,
        origin,
        undefined,
        { rows: a.rows },
        { id: String(a.id) },
      ),
  },
  {
    name: "paycraft_sync_product",
    title: "Sync one product (writes to live providers)",
    description:
      "Pushes a single product to its providers. No confirm_count — the subject is named explicitly. " +
      "Optionally narrow to one provider. Requires products:sync. Handles every product type: a "  +
      "subscription becomes a Play base plan / App Store subscription, while a consumable or "     +
      "one_time becomes a Play MANAGED PRODUCT (inappproducts) / App Store in-app purchase. A "    +
      "freshly created native product is normally NOT yet purchasable — Play needs a published "   +
      "APK and the App Store needs a review screenshot — and the response says so as a warning "   +
      "rather than reporting a success the storefront will not honour.",
    inputSchema: obj(
      { ...TENANT,
        id: { type: "string", description: "Product UUID." },
        provider: {
          type: "string",
          enum: ["stripe", "razorpay", "cashfree", "google_play", "app_store"],
        },
      },
      ["id"],
    ),
    destructive: true,
    invoke: (a, auth, origin) =>
      call(
        productSyncPOST,
        "POST",
        `/api/v1/products/${a.id}/sync`,
        auth,
        origin,
        { provider: a.provider },
        undefined,
        { id: String(a.id) },
      ),
  },
  {
    name: "paycraft_retire_product",
    title: "Retire a product (stops sales at the live stores)",
    description:
      "Stops a product being sold: deactivates its base plans at each connected store, then marks " +
      "the PayCraft row inactive — PROVIDERS FIRST, because a row flipped inactive first drops out " +
      "of every sync and the storefront is never told (that is how a retired plan stayed on sale). " +
      "Deactivate, never delete: existing subscribers keep renewing, as the stores require. " +
      "REFUSES with 409 when the product has active/trialing/past_due subscribers — stopping sales " +
      "on a live cohort is the operator's call. Requires products:write.",
    inputSchema: obj({ ...TENANT, id: { type: "string", description: "Product UUID." } }, ["id"]),
    destructive: true,
    invoke: (a, auth, origin) =>
      call(
        productRetirePOST,
        "POST",
        `/api/v1/products/${a.id}/retire`,
        auth,
        origin,
        undefined,
        undefined,
        { id: String(a.id) },
      ),
  },
  {
    name: "paycraft_sync_events",
    title: "Sync run events",
    description:
      "Per-provider events for a sync run. Where a summary says a provider failed, these rows say " +
      "why. Pass run_id from a sync result. Requires products:read.",
    inputSchema: obj({ ...TENANT,
      run_id: { type: "string" },
      provider: { type: "string" },
      status: { type: "string" },
      ...PAGING,
    }),
    invoke: (a, auth, origin) => call(syncEventsGET, "GET", "/api/v1/sync/events", auth, origin, a),
  },
  {
    name: "paycraft_subscribers",
    title: "List subscriptions",
    description:
      "Subscription records, filterable by email, status, provider and mode. Filter by mode when " +
      "answering a live question — a test-mode row answers a different one. Requires subscribers:read.",
    inputSchema: obj({ ...TENANT,
      email: { type: "string" },
      status: { type: "string" },
      provider: { type: "string" },
      mode: { type: "string", enum: ["test", "live"] },
      ...PAGING,
    }),
    invoke: (a, auth, origin) => call(subscribersGET, "GET", "/api/v1/subscribers", auth, origin, a),
  },
  {
    name: "paycraft_entitlements",
    title: "List entitlements",
    description:
      "What PayCraft GRANTS, as opposed to what a provider bills — the two disagree during grace " +
      "periods and refunds, and this is the one an app should trust. Requires subscribers:read.",
    inputSchema: obj({ ...TENANT,
      app_user_id: { type: "string" },
      provider: { type: "string" },
      state: { type: "string" },
      ...PAGING,
    }),
    invoke: (a, auth, origin) =>
      call(entitlementsGET, "GET", "/api/v1/entitlements", auth, origin, a),
  },
  {
    name: "paycraft_coupons",
    title: "List coupons",
    description: "Discount codes with their per-provider counterparts. Requires coupons:read.",
    inputSchema: obj({ ...TENANT, code: { type: "string" }, ...PAGING }),
    invoke: (a, auth, origin) => call(couponsGET, "GET", "/api/v1/coupons", auth, origin, a),
  },
  {
    name: "paycraft_create_coupon",
    title: "Create or update a coupon code",
    description:
      "Creates a discount code buyers enter at checkout (checkout-initiate `coupon_code`), or updates the one with the " +
      "same code. percent_off 1–100; a 100% code is granted by PayCraft with no payment, once per buyer. skus limits it " +
      "to those products (omit for all). Requires products:write.",
    inputSchema: obj({
      ...TENANT,
      code: { type: "string", description: "3–40 letters, digits, - or _. Stored upper-case." },
      percent_off: { type: "integer", minimum: 1, maximum: 100 },
      skus: { type: "array", items: { type: "string" }, description: "Product SKUs the code applies to. Empty = all." },
      max_redemptions: { type: ["integer", "null"], description: "Total live redemptions allowed. null = unlimited." },
      redeem_by: { type: ["string", "null"], description: "ISO time after which the code stops working." },
      duration: { type: "string", enum: ["once", "repeating", "forever"], description: "For plans: how long the discount lasts. Default once." },
      duration_in_months: { type: ["integer", "null"] },
      name: { type: ["string", "null"] },
      active: { type: "boolean" },
    }, ["code", "percent_off"]),
    invoke: (a, auth, origin) => {
      const { tenant_id: _t, ...body } = a as Record<string, unknown>
      return call(couponsPOST, "POST", "/api/v1/coupons", auth, origin, undefined, body)
    },
  },
  {
    name: "paycraft_paywall",
    title: "Paywall configuration",
    description:
      "What the SDK renders. Useful as a snapshot to diff between deploys. Requires paywall:read.",
    inputSchema: obj({ ...TENANT }),
    invoke: (_a, auth, origin) => call(paywallGET, "GET", "/api/v1/paywall", auth, origin),
  },
  {
    name: "paycraft_paywall_apply_template",
    title: "Apply a paywall template to the draft",
    description:
      "Applies a gallery template to the app's DRAFT paywall tree (mode create replaces the draft, " +
      "update re-applies keeping localizations). Draft only — buyers see nothing until " +
      "paycraft_paywall_publish. Requires paywall:write.",
    inputSchema: obj(
      {
        ...TENANT,
        slug: { type: "string", description: "Template slug from the gallery." },
        mode: { type: "string", enum: ["create", "update"], description: "Default create." },
      },
      ["slug"],
    ),
    invoke: (a, auth, origin) =>
      call(paywallTemplatePOST, "POST", "/api/v1/paywall/templates", auth, origin, undefined, {
        slug: a.slug,
        ...(a.mode !== undefined ? { mode: a.mode } : {}),
      }),
  },
  {
    name: "paycraft_paywall_save_workflow",
    title: "Save the draft paywall workflow",
    description:
      "Replaces the DRAFT paywall component tree. Validated server-side (unknown component types, " +
      "missing step ids and scripts are refused with the validator's message). Draft only — call " +
      "paycraft_paywall_publish to ship it. Requires paywall:write.",
    inputSchema: obj(
      { ...TENANT, workflow: { type: "object", description: "The whole workflow tree (schema_version, steps, initial_step_id)." } },
      ["workflow"],
    ),
    invoke: (a, auth, origin) =>
      call(paywallWorkflowPUT, "PUT", "/api/v1/paywall/workflow", auth, origin, undefined, { workflow: a.workflow }),
  },
  {
    name: "paycraft_paywall_update_copy",
    title: "Update paywall copy fields",
    description:
      "Changes NAMED flat paywall fields (hero_title, value_props, cta_*, trial_disclosure_*, " +
      "settings_* …) and leaves every other column exactly as it was — merged server-side, because " +
      "the underlying upsert overwrites every column. Unknown keys are refused, not ignored. Takes " +
      "effect for the SDK immediately (these columns have no draft). Requires paywall:write.",
    inputSchema: obj(
      { ...TENANT, fields: { type: "object", description: "Only the fields to change, e.g. {\"hero_title\": \"Go Pro\"}." } },
      ["fields"],
    ),
    // Live copy — no draft for these columns — so flagged like publish.
    destructive: true,
    invoke: (a, auth, origin) =>
      call(paywallPATCH, "PATCH", "/api/v1/paywall", auth, origin, undefined, { fields: a.fields }),
  },
  {
    name: "paycraft_paywall_add_product",
    title: "Put a product on the paywall",
    description:
      "Adds a package card for one product (by sku) to the DRAFT paywall tree: a copy of the last card with " +
      "the product's own name and note. Use after creating and syncing a product; readiness lists such " +
      "products under paywall_gaps. publish:true also publishes, unless the draft held other unpublished " +
      "changes (then it says so and leaves publishing to paycraft_paywall_publish). Requires paywall:write.",
    inputSchema: obj(
      {
        ...TENANT,
        sku: { type: "string", description: "The product's SKU." },
        publish: { type: "boolean", description: "Also publish, so buyers see the card. Default false." },
      },
      ["sku"],
    ),
    destructive: true,
    invoke: (a, auth, origin) =>
      call(paywallPackagePOST, "POST", "/api/v1/paywall/packages", auth, origin, undefined, {
        sku: a.sku,
        ...(a.publish !== undefined ? { publish: a.publish } : {}),
      }),
  },
  {
    name: "paycraft_paywall_publish",
    title: "Publish the draft paywall (buyers see it)",
    description:
      "Publishes the draft workflow — the one paywall call that changes what a customer sees. " +
      "Refused when there is no draft. Requires paywall:write.",
    inputSchema: obj({ ...TENANT }),
    destructive: true,
    invoke: (_a, auth, origin) => call(paywallPublishPOST, "POST", "/api/v1/paywall/workflow", auth, origin),
  },
  {
    name: "paycraft_onboarding_state",
    title: "Onboarding state for an app",
    description:
      "The onboarding SoT for this app: current_step and every step with its status " +
      "(passed/failed/blocked) and evidence, plus the account owner's customer state when the key " +
      "is account-scoped. A passed step is a CLAIM — re-verify it before trusting it. Requires " +
      "onboarding:read.",
    inputSchema: obj({ ...TENANT }),
    invoke: (_a, auth, origin) => call(onboardingGET, "GET", "/api/v1/onboarding/state", auth, origin),
  },
  {
    name: "paycraft_onboarding_record",
    title: "Record an onboarding step",
    description:
      "Writes one app step to the onboarding SoT. passed needs evidence (the proof); failed needs " +
      "evidence (the observed failure — record it BEFORE healing so the SoT shows the drift); " +
      "blocked needs blocked_reason from the closed set. Same validation as the dashboard. " +
      "Requires onboarding:write.",
    inputSchema: obj(
      {
        ...TENANT,
        step_id: { type: "string", description: "e.g. A5." },
        status: { type: "string", enum: [...STATUSES] },
        evidence: { type: "object", description: "Probe result (passed) or observed failure (failed)." },
        blocked_reason: {
          type: "string",
          enum: [...BLOCKED_REASONS],
        },
      },
      ["step_id", "status"],
    ),
    invoke: (a, auth, origin) => {
      const { tenant_id: _t, ...body } = a
      return call(onboardingPATCH, "PATCH", "/api/v1/onboarding/state", auth, origin, undefined, body)
    },
  },
  {
    name: "paycraft_store_readiness",
    title: "Are the store products sellable?",
    description:
      "Asks the App Store and Google Play whether each product is actually SELLABLE (metadata, " +
      "territories, base plans) — not whether a sync once returned an id. Same payload as the " +
      "dashboard's store-readiness check. Requires products:read.",
    inputSchema: obj({ ...TENANT }),
    invoke: (_a, auth, origin) =>
      call(storeReadinessGET, "GET", "/api/v1/products/store-readiness", auth, origin),
  },
  {
    name: "paycraft_webhooks",
    title: "Inbound webhook deliveries",
    description:
      "Webhook deliveries with redacted payloads. Filter status=failed to answer whether anything " +
      "was dropped after a provider incident. Requires webhooks:read.",
    inputSchema: obj({ ...TENANT,
      provider: { type: "string" },
      status: { type: "string" },
      event_type: { type: "string" },
      mode: { type: "string", enum: ["test", "live"] },
      ...PAGING,
    }),
    invoke: (a, auth, origin) => call(webhooksGET, "GET", "/api/v1/webhooks", auth, origin, a),
  },
  {
    name: "paycraft_audit",
    title: "Audit trail",
    description:
      "Who changed what, including this API's own actions (actor_type=api_key). Requires audit:read.",
    inputSchema: obj({ ...TENANT, action: { type: "string" }, actor_type: { type: "string" }, ...PAGING }),
    invoke: (a, auth, origin) => call(auditGET, "GET", "/api/v1/audit", auth, origin, a),
  },
  {
    name: "paycraft_attempts",
    title: "Payment attempts (list)",
    description:
      "Every purchase attempt with its current state, the stage / class / code it failed at, provider and " +
      "country, newest first. Filter state=failed provider=stripe country=IN since=… to answer which Stripe " +
      "attempts from India failed yesterday; pagination.total is the count. No buyer identity is returned. " +
      "Requires subscribers:read.",
    inputSchema: obj({ ...TENANT, ...ATTEMPT_FILTER, ...PAGING }),
    invoke: (a, auth, origin) => call(attemptsGET, "GET", "/api/v1/attempts", auth, origin, ownArgs(a)),
    session: (sb, tenantId, a) => listAttemptsResponse(sb, tenantId, sessionUrl("/api/v1/attempts", tenantId, ownArgs(a))),
  },
  {
    name: "paycraft_attempt",
    title: "One attempt and its timeline",
    description:
      "One attempt, by its id or attempt_id, with its full attempt_events timeline: every stage transition and " +
      "each failure's stage, class, code and message (at most 200 characters). Use it to explain why a single " +
      "purchase failed. Requires subscribers:read.",
    inputSchema: obj({ ...TENANT, id: { type: "string", description: "The attempt's id or attempt_id." } }, ["id"]),
    invoke: (a, auth, origin) =>
      call(attemptGET, "GET", attemptPath(a.id), auth, origin, undefined, undefined, { id: String(a.id ?? "") }),
    session: (sb, tenantId, a) => attemptResponse(sb, tenantId, a.id === undefined ? undefined : String(a.id)),
  },
  {
    name: "paycraft_payment_health",
    title: "Payment health aggregates",
    description:
      "Where purchase attempts fail and where buyers give up, over a window: failure rate by stage, provider " +
      "and country; abandon rate by step; paid-not-granted count; resume-reminder reach (scheduled / " +
      "(scheduled + skipped for lack of notification permission)). The same numbers as the dashboard's " +
      "Payment health panel. Start here for 'why did revenue drop yesterday'. Requires subscribers:read.",
    inputSchema: obj({ ...TENANT, ...WINDOW }),
    invoke: (a, auth, origin) => call(paymentHealthGET, "GET", "/api/v1/payment-health", auth, origin, ownArgs(a)),
    session: (sb, tenantId, a) =>
      paymentHealthResponse(sb, tenantId, sessionUrl("/api/v1/payment-health", tenantId, ownArgs(a))),
  },
  {
    name: "paycraft_funnel",
    title: "Paywall funnel",
    description:
      "Distinct buyers at each paywall step (paywall_view → plan_select → checkout_start → purchase_success) " +
      "with the drop between steps and per-country / per-provider splits — the Analytics page's funnel. " +
      "Requires subscribers:read.",
    inputSchema: obj({ ...TENANT, ...WINDOW }),
    invoke: (a, auth, origin) => call(funnelGET, "GET", "/api/v1/funnel", auth, origin, ownArgs(a)),
    session: (sb, tenantId, a) => funnelResponse(sb, tenantId, sessionUrl("/api/v1/funnel", tenantId, ownArgs(a))),
  },
  {
    name: "paycraft_analytics",
    title: "Joined analytics (GA4 + provider truth)",
    description:
      "The Analytics page's joined report under one filter set: the paywall funnel with Paid = purchases the " +
      "providers confirmed, Payment health (failures by stage and reason, abandons), and the app's GA4 behaviour for " +
      "its own streams (funnel by users, by platform / country / app version, users per day). Filters: days (7 / 30 / " +
      "90), platform, country (ISO alpha-2), app_version, plan (SKU). Use it to say what happened with users and where " +
      "they leave. Requires subscribers:read.",
    inputSchema: obj({
      ...TENANT,
      days: { type: "integer", enum: [7, 30, 90], description: "The window in days (default 30, capped at the plan's retention)." },
      platform: { type: "string", enum: ["android", "ios", "web", "desktop", "macos"] },
      country: { type: "string", description: "ISO 3166-1 alpha-2, e.g. IN." },
      app_version: { type: "string", description: "The app's version string, e.g. 2.4.1." },
      plan: { type: "string", description: "A catalogue SKU, e.g. pro-annual." },
      mode: WINDOW.mode,
    }),
    invoke: (a, auth, origin) => call(analyticsGET, "GET", "/api/v1/analytics", auth, origin, ownArgs(a)),
    session: (sb, tenantId, a) =>
      analyticsResponse(sb, tenantId, sessionUrl("/api/v1/analytics", tenantId, ownArgs(a)), { account: paycraftGa4Account() }),
  },
]

export const TOOLS_BY_NAME = new Map(MCP_TOOLS.map((t) => [t.name, t]))
