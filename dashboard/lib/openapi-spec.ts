/**
 * OpenAPI 3.1 description of the PayCraft management API.
 *
 * Hand-written against the ACTUAL route behaviour rather than generated from types, because the
 * parts a caller most needs — which scope each endpoint demands, why a 409 is an instruction rather
 * than a wall, that Play/App Store readiness can only ever be satisfied by a human — live in the
 * authorization layer and the database, not in a TypeScript signature.
 *
 * Kept in one module so the spec endpoint and the docs page cannot disagree about what the API is.
 */

export const OPENAPI_SPEC = {
  openapi: "3.1.0",
  info: {
    title: "PayCraft Management API",
    version: "1.0.0",
    summary: "Machine access to a PayCraft tenant: provider readiness and product sync.",
    description: [
      "Server-to-server API for automating a PayCraft tenant from CI, a deploy pipeline, or an agent.",
      "",
      "### Why it exists",
      "Every other admin surface authenticates with a browser session. Owner accounts commonly sign in",
      "with Google, which has no password, and Google refuses automated browsers outright — so before",
      "this API there was no way to run an admin operation without a human at a keyboard.",
      "",
      "### Authentication",
      "Send a secret key as a bearer token: `Authorization: Bearer pcsk_…`.",
      "",
      "The **tenant is derived from the key**, never from the request. No endpoint accepts a tenant id,",
      "in the body, the query string, or a header — a bearer credential that let the caller name the",
      "tenant would be a key to every tenant.",
      "",
      "Keys are stored only as a SHA-256 hash, so a database dump yields nothing usable and a lost key",
      "cannot be recovered — mint a new one. Create and revoke them under **Settings → Developer API**.",
      "",
      "### Scopes",
      "Each endpoint demands exactly one scope, and a key carries a closed set. A read key cannot",
      "bulk-write to live payment providers even though both sit behind the same authentication.",
      "",
      "| Scope | Grants |",
      "|---|---|",
      "| `readiness:read` | `GET /v1/readiness` |",
      "| `products:read` | `GET /v1/sync` (the drift report) |",
      "| `products:sync` | `POST /v1/sync` (bulk-writes to live providers) |",
      "| `providers:read` | `GET /v1/providers` |",
      "| `tenant:read` | `GET /v1/tenant` |",
      "| `subscribers:read` | `GET /v1/subscribers`, `GET /v1/entitlements`, `GET /v1/attempts`, `GET /v1/attempts/{id}`, `GET /v1/payment-health`, `GET /v1/funnel` |",
      "| `coupons:read` | `GET /v1/coupons` |",
      "| `paywall:read` | `GET /v1/paywall` |",
      "| `paywall:write` | `PATCH /v1/paywall`, `POST /v1/paywall/templates`, `PUT`/`POST /v1/paywall/workflow` |",
      "| `onboarding:read` | `GET /v1/onboarding/state` |",
      "| `onboarding:write` | `PATCH /v1/onboarding/state` |",
      "| `products:write` (also) | `PUT /v1/allowance` (monthly free allowance of a metered action) |",
      "| `allowance:refund` | `POST /v1/allowance/refund` (server-to-server: give back a use your server failed to deliver) |",
      "| `subscribers:read` (also) | `GET /v1/analytics` (joined GA4 + provider-truth report), `GET /v1/analytics/findings` |",
      "| `subscribers:write` | `POST /v1/subscribers/change-plan`, `POST /v1/subscribers/cancel` (server-to-server: change or cancel a subscriber's plan by email), `POST /v1/sandbox/events` (fire a sandbox event at a test subscriber) |",
      "| `analytics:write` | `POST`/`PATCH /v1/analytics/findings` (record AI-audit findings; move them suggested → in_progress → implemented → verified, or dismissed) |",
      "| `balances:read` | `GET /v1/balances` (server-to-server: a buyer's consumable balances by email and mode) |",
      "| `balances:write` | `POST /v1/balances/claim` (server-to-server: move a buyer's units into your own ledger, once per key) |",
      "| `security:read` | `GET /v1/security` |",
      "| `security:write` | `PUT /v1/security` (409 `confirm_would_refuse` until the 7-day count is echoed) |",
      "| `webhooks:read` | `GET /v1/webhooks` |",
      "| `audit:read` | `GET /v1/audit` |",
      "",
      "### Pagination",
      "List endpoints take `limit` (1–200, default 50) and `offset`, and return a `pagination` object",
      "carrying `total` and `has_more`. An out-of-range `limit` is clamped rather than rejected.",
      "",
      "### Rate limiting",
      "A token bucket per tenant: 120 requests, refilling at 1/second. Over the limit returns `429`.",
      "",
      "### Test mode",
      "Stripe, Razorpay and other PSPs reach test readiness through a test credential plus a product",
      "sync. **Google Play and the App Store cannot** — neither store exposes an API to enable or assert",
      "test mode. Those rows carry `manual_steps` describing work a person must do on a device, and turn",
      "green only when a real sandbox purchase reaches PayCraft.",
    ].join("\n"),
    contact: { name: "PayCraft", url: "https://paycraft.mobilebytesensei.com" },
  },
  servers: [
    { url: "https://api.paycraft.mobilebytesensei.com/v1", description: "Production" },
    {
      url: "https://paycraft.mobilebytesensei.com/api/v1",
      description: "Production (same API on the dashboard host)",
    },
  ],
  tags: [
    { name: "Tenant", description: "The account this key belongs to." },
    { name: "Readiness", description: "Whether each provider can transact, per mode." },
    { name: "Catalogue", description: "Products, pricing and coupons." },
    { name: "Sync", description: "Reconcile products and payment artifacts with each provider." },
    { name: "Customers", description: "Subscriptions and entitlement state." },
    { name: "Payment attempts", description: "Every purchase attempt, its timeline, and the failure / funnel aggregates over them. No buyer identity is returned." },
    { name: "Operations", description: "Webhook deliveries and the audit trail." },
    { name: "Security", description: "Identity enforcement: what an unverified device may still do." },
  ],
  security: [{ bearerAuth: [] }],
  paths: {
    "/tenant": {
      get: {
        tags: ["Tenant"],
        operationId: "getTenant",
        summary: "The account this key belongs to",
        description: "Plan, subscriber limit and the calling key's own scopes — a credential that describes itself.",
        security: [{ bearerAuth: ["tenant:read"] }],
        responses: {
          "200": { description: "Tenant metadata plus the calling key's scopes.", content: { "application/json": { schema: { type: "object" } } } },
          "401": { $ref: "#/components/responses/Unauthorized" },
          "403": { $ref: "#/components/responses/Forbidden" },
          "429": { $ref: "#/components/responses/RateLimited" },
        },
      },
    },
    "/products": {
      post: {
        tags: ["Catalogue"],
        operationId: "createProduct",
        summary: "Create a catalogue product",
        description:
          "The CREATE half of the catalogue lifecycle. Writes PayCraft only — nothing reaches a storefront until POST /products/{id}/sync. " +
          "Refuses a SKU that already exists with 409, because the underlying write is an upsert on (tenant, sku) and a live SKU may already be synced to several storefronts; send upsert:true to mean it. " +
          "`play_product_id` / `app_store_product_id` are NOT writable — the sync sets them once a store has accepted the product.",
        security: [{ bearerAuth: ["products:write"] }],
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["sku", "display_name"],
                properties: {
                  sku: { type: "string", maxLength: 128, description: "Stable catalogue id, unique per app. Immutable afterwards." },
                  display_name: { type: "string", maxLength: 120 },
                  interval: { type: "string", enum: ["week", "month", "quarter", "semiannual", "year"] },
                  type: { type: "string", enum: ["subscription", "one_time", "consumable"], default: "subscription" },
                  base_price_cents: { type: "integer", minimum: 0, description: "Reference price in MINOR units. Per-country prices go through PUT /products/{id}/pricing." },
                  base_currency: { type: "string", default: "USD" },
                  trial_enabled: { type: "boolean", default: true },
                  trial_duration_days: { type: "integer", minimum: 0, maximum: 365 },
                  trial_per_platform: {
                    type: "object",
                    nullable: true,
                    description:
                      "Per-platform trial override (android/ios/web/desktop -> days). BEATS trial_duration_days whenever non-empty, " +
                      "so a stale entry makes the product serve a trial length its own catalogue disowns. Send null to clear.",
                    additionalProperties: { type: "integer", minimum: 0, maximum: 365 },
                  },
                  active: { type: "boolean" },
                  display_order: { type: "integer" },
                  pricing_mode: { type: "string", enum: ["auto", "global", "manual"] },
                  discount_percent: { type: "integer", minimum: 0, maximum: 100 },
                  upsert: { type: "boolean", description: "Update instead of 409 when the SKU exists." },
                },
              },
            },
          },
        },
        responses: {
          "201": { description: "Created." },
          "200": { description: "Existing SKU updated (upsert:true)." },
          "400": { description: "Validation failed; the body names the field.", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          "409": { description: "SKU already exists and upsert was not requested.", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          "401": { $ref: "#/components/responses/Unauthorized" },
          "403": { $ref: "#/components/responses/Forbidden" },
        },
      },
      get: {
        tags: ["Catalogue"],
        operationId: "listProducts",
        summary: "The product catalogue",
        description: "Each row carries the provider ids the product synced to, so one call answers whether it landed at Stripe, Play and the App Store.",
        security: [{ bearerAuth: ["products:read"] }],
        parameters: [
          { $ref: "#/components/parameters/limit" },
          { $ref: "#/components/parameters/offset" },
          {
            name: "sku", in: "query", required: false, schema: { type: "string" },
            description: "Filter by sku.",
          },
          {
            name: "type", in: "query", required: false, schema: { type: "string" },
            description: "Filter by type.",
          },
        ],
        responses: {
          "200": {
            description: "A page of results.",
            content: { "application/json": { schema: { $ref: "#/components/schemas/PagedResponse" } } },
          },
          "401": { $ref: "#/components/responses/Unauthorized" },
          "403": { $ref: "#/components/responses/Forbidden" },
          "429": { $ref: "#/components/responses/RateLimited" },
          "500": { $ref: "#/components/responses/ServerError" },
        },
      },
    },
    "/products/{id}": {
      patch: {
        tags: ["Catalogue"],
        operationId: "updateProduct",
        summary: "Update a product's catalogue fields",
        description:
          "Changes named fields and leaves everything else as it was. Implemented as read-merge-write: the underlying upsert overwrites twenty columns, so a partial row would null the rest — store ids included, which would detach a live listing from the row that syncs it. " +
          "`sku` is immutable (it is the conflict key; changing it would create a SECOND product and leave this one sellable). " +
          "Send `trial_per_platform: null` to clear a per-platform trial override. " +
          "Catalogue only: storefronts keep serving the previous values until POST /products/{id}/sync, and the response says so.",
        security: [{ bearerAuth: ["products:write"] }],
        parameters: [{ name: "id", in: "path", required: true, schema: { type: "string", format: "uuid" } }],
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                type: "object",
                minProperties: 1,
                properties: {
                  display_name: { type: "string", maxLength: 120 },
                  interval: { type: "string", enum: ["week", "month", "quarter", "semiannual", "year"] },
                  type: { type: "string", enum: ["subscription", "one_time", "consumable"], default: "subscription" },
                  base_price_cents: { type: "integer", minimum: 0, description: "Reference price in MINOR units. Per-country prices go through PUT /products/{id}/pricing." },
                  base_currency: { type: "string", default: "USD" },
                  trial_enabled: { type: "boolean", default: true },
                  trial_duration_days: { type: "integer", minimum: 0, maximum: 365 },
                  trial_per_platform: {
                    type: "object",
                    nullable: true,
                    description:
                      "Per-platform trial override (android/ios/web/desktop -> days). BEATS trial_duration_days whenever non-empty, " +
                      "so a stale entry makes the product serve a trial length its own catalogue disowns. Send null to clear.",
                    additionalProperties: { type: "integer", minimum: 0, maximum: 365 },
                  },
                  active: { type: "boolean" },
                  display_order: { type: "integer" },
                  pricing_mode: { type: "string", enum: ["auto", "global", "manual"] },
                  discount_percent: { type: "integer", minimum: 0, maximum: 100 },
                },
              },
            },
          },
        },
        responses: {
          "200": { description: "Updated; `updated` lists the fields that changed." },
          "400": { description: "Validation failed, or an unknown/immutable field was sent.", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          "404": { description: "No such product on this tenant.", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          "401": { $ref: "#/components/responses/Unauthorized" },
          "403": { $ref: "#/components/responses/Forbidden" },
        },
      },
      get: {
        tags: ["Catalogue"],
        operationId: "getProduct",
        summary: "One product, with pricing rows",
        security: [{ bearerAuth: ["products:read"] }],
        parameters: [{ name: "id", in: "path", required: true, schema: { type: "string", format: "uuid" } }],
        responses: {
          "200": { description: "The product and its per-currency pricing.", content: { "application/json": { schema: { type: "object" } } } },
          "404": { description: "No such product on this tenant.", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          "401": { $ref: "#/components/responses/Unauthorized" },
          "403": { $ref: "#/components/responses/Forbidden" },
        },
      },
    },
    "/products/{id}/pricing": {
      put: {
        tags: ["Catalogue"],
        operationId: "setProductPricing",
        summary: "Set a product's per-country prices",
        description:
          "UPSERT per locale: an omitted locale keeps its current price, so a partial request cannot silently un-price a live region. " +
          "Does NOT reach a store — call POST /products/{id}/sync afterwards and read its per-provider verdicts. " +
          "A product with NO rows here syncs with its base currency alone, which is how a subscription reaches Google Play priced in one region and is unbuyable everywhere else. " +
          "`amount_cents` is minor units (₹89.99 → 8999); zero-decimal currencies (JPY, KRW, …) are refused because that convention is ambiguous for them.",
        security: [{ bearerAuth: ["products:write"] }],
        parameters: [{ name: "id", in: "path", required: true, schema: { type: "string", format: "uuid" } }],
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["rows"],
                properties: {
                  rows: {
                    type: "array",
                    minItems: 1,
                    maxItems: 64,
                    items: {
                      type: "object",
                      required: ["locale", "currency", "amount_cents"],
                      properties: {
                        locale: { type: "string", description: "ISO 3166-1 alpha-2 country, e.g. IN." },
                        currency: { type: "string", description: "ISO 4217, e.g. INR." },
                        amount_cents: { type: "integer", minimum: 1, description: "Minor units." },
                      },
                    },
                  },
                },
              },
            },
          },
        },
        responses: {
          "200": { description: "The pricing rows as they now stand, read back from the table. Pushed to every connected provider in the same call; `sync` carries each provider's verdict.", content: { "application/json": { schema: { type: "object" } } } },
          "400": { description: "A malformed row. The price is refused rather than coerced, because a coerced price is a charge nobody authorised.", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          "404": { description: "No such product on this tenant.", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          "401": { $ref: "#/components/responses/Unauthorized" },
          "403": { $ref: "#/components/responses/Forbidden" },
        },
      },
    },
    "/products/{id}/sync": {
      post: {
        tags: ["Sync"],
        operationId: "syncProduct",
        summary: "Push one product to its providers",
        description: "The scoped counterpart to POST /v1/sync. No confirm_count: this names its single subject in the URL, so there is no unenumerated set to confirm. Optional `provider` narrows it further.",
        security: [{ bearerAuth: ["products:sync"] }],
        parameters: [
          { name: "id", in: "path", required: true, schema: { type: "string", format: "uuid" } },
          { name: "provider", in: "query", required: false, schema: { type: "string", enum: ["stripe","razorpay","cashfree","google_play","app_store"] } },
        ],
        responses: {
          "200": { description: "Per-provider verdicts. Inspect them — a provider can fail while the call succeeds.", content: { "application/json": { schema: { type: "object" } } } },
          "404": { description: "No such product on this tenant.", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          "401": { $ref: "#/components/responses/Unauthorized" },
          "403": { $ref: "#/components/responses/Forbidden" },
        },
      },
    },
    "/products/{id}/retire": {
      post: {
        tags: ["Catalogue"],
        operationId: "retireProduct",
        summary: "Stop selling a product, everywhere",
        description:
          "Deactivates the product's base plans at each connected store, THEN marks the PayCraft row inactive. " +
          "Order matters: a row flipped inactive first drops out of `tenant_products_needs_sync` (which filters active=TRUE), so the storefront would never be told — that is how a retired plan stays on sale. " +
          "Deactivate, never delete: existing subscribers keep renewing, as the stores require. " +
          "Refuses with 409 when the product has active/trialing/past_due subscribers.",
        security: [{ bearerAuth: ["products:write"] }],
        parameters: [{ name: "id", in: "path", required: true, schema: { type: "string", format: "uuid" } }],
        responses: {
          "200": { description: "Per-provider verdicts plus `retired_everywhere`. Inspect them — a store can refuse while the call succeeds.", content: { "application/json": { schema: { type: "object" } } } },
          "409": { description: "The product has live subscribers; stopping sales on a live cohort is an operator decision.", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          "404": { description: "No such product on this tenant.", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          "401": { $ref: "#/components/responses/Unauthorized" },
          "403": { $ref: "#/components/responses/Forbidden" },
        },
      },
    },
    "/providers": {
      get: {
        tags: ["Readiness"],
        operationId: "listProviders",
        summary: "Connected providers",
        description: "Connections and their payment-link maps. Never credentials — there is no endpoint that decrypts a provider secret.",
        security: [{ bearerAuth: ["providers:read"] }],
        parameters: [
          { $ref: "#/components/parameters/limit" },
          { $ref: "#/components/parameters/offset" },
          {
            name: "provider", in: "query", required: false, schema: { type: "string" },
            description: "Filter by provider.",
          },
        ],
        responses: {
          "200": {
            description: "A page of results.",
            content: { "application/json": { schema: { $ref: "#/components/schemas/PagedResponse" } } },
          },
          "401": { $ref: "#/components/responses/Unauthorized" },
          "403": { $ref: "#/components/responses/Forbidden" },
          "429": { $ref: "#/components/responses/RateLimited" },
          "500": { $ref: "#/components/responses/ServerError" },
        },
      },
    },
    "/sync/events": {
      get: {
        tags: ["Sync"],
        operationId: "listSyncEvents",
        summary: "Per-provider events for a run",
        description: "Pass run_id from a sync response. Where the summary says a provider failed, these rows say why.",
        security: [{ bearerAuth: ["products:read"] }],
        parameters: [
          { $ref: "#/components/parameters/limit" },
          { $ref: "#/components/parameters/offset" },
          {
            name: "run_id", in: "query", required: false, schema: { type: "string" },
            description: "Filter by run_id.",
          },
          {
            name: "provider", in: "query", required: false, schema: { type: "string" },
            description: "Filter by provider.",
          },
          {
            name: "status", in: "query", required: false, schema: { type: "string" },
            description: "Filter by status.",
          },
        ],
        responses: {
          "200": {
            description: "A page of results.",
            content: { "application/json": { schema: { $ref: "#/components/schemas/PagedResponse" } } },
          },
          "401": { $ref: "#/components/responses/Unauthorized" },
          "403": { $ref: "#/components/responses/Forbidden" },
          "429": { $ref: "#/components/responses/RateLimited" },
          "500": { $ref: "#/components/responses/ServerError" },
        },
      },
    },
    "/subscribers": {
      get: {
        tags: ["Customers"],
        operationId: "listSubscribers",
        summary: "Subscription records",
        description: "Filterable by mode, so a live question is not answered by a test-mode row.",
        security: [{ bearerAuth: ["subscribers:read"] }],
        parameters: [
          { $ref: "#/components/parameters/limit" },
          { $ref: "#/components/parameters/offset" },
          {
            name: "email", in: "query", required: false, schema: { type: "string" },
            description: "Filter by email.",
          },
          {
            name: "status", in: "query", required: false, schema: { type: "string" },
            description: "Filter by status.",
          },
          {
            name: "provider", in: "query", required: false, schema: { type: "string" },
            description: "Filter by provider.",
          },
          {
            name: "mode", in: "query", required: false, schema: { type: "string" },
            description: "Filter by mode.",
          },
        ],
        responses: {
          "200": {
            description: "A page of results.",
            content: { "application/json": { schema: { $ref: "#/components/schemas/PagedResponse" } } },
          },
          "401": { $ref: "#/components/responses/Unauthorized" },
          "403": { $ref: "#/components/responses/Forbidden" },
          "429": { $ref: "#/components/responses/RateLimited" },
          "500": { $ref: "#/components/responses/ServerError" },
        },
      },
    },
    "/entitlements": {
      get: {
        tags: ["Customers"],
        operationId: "listEntitlements",
        summary: "Canonical entitlement state",
        description: "What PayCraft grants, as opposed to what a provider bills. The two disagree during grace periods and refunds; this is the one an app should trust. `is_sandbox` is also the evidence that turns store test readiness green.",
        security: [{ bearerAuth: ["subscribers:read"] }],
        parameters: [
          { $ref: "#/components/parameters/limit" },
          { $ref: "#/components/parameters/offset" },
          {
            name: "app_user_id", in: "query", required: false, schema: { type: "string" },
            description: "Filter by app_user_id.",
          },
          {
            name: "provider", in: "query", required: false, schema: { type: "string" },
            description: "Filter by provider.",
          },
          {
            name: "state", in: "query", required: false, schema: { type: "string" },
            description: "Filter by state.",
          },
        ],
        responses: {
          "200": {
            description: "A page of results.",
            content: { "application/json": { schema: { $ref: "#/components/schemas/PagedResponse" } } },
          },
          "401": { $ref: "#/components/responses/Unauthorized" },
          "403": { $ref: "#/components/responses/Forbidden" },
          "429": { $ref: "#/components/responses/RateLimited" },
          "500": { $ref: "#/components/responses/ServerError" },
        },
      },
    },
    "/coupons": {
      post: {
        tags: ["Catalogue"],
        operationId: "saveCoupon",
        summary: "Create or update a discount code",
        description:
          "Creates a code buyers enter at checkout (`checkout-initiate` body `coupon_code`), or updates the one with the same `code`. " +
          "`skus` limits it to those products. A 100% code is granted by PayCraft with no payment, once per buyer.",
        security: [{ bearerAuth: ["products:write"] }],
        requestBody: {
          required: true,
          content: { "application/json": { schema: {
            type: "object", required: ["code", "percent_off"],
            properties: {
              code: { type: "string" }, percent_off: { type: "integer", minimum: 1, maximum: 100 },
              skus: { type: "array", items: { type: "string" } },
              max_redemptions: { type: "integer", nullable: true }, redeem_by: { type: "string", format: "date-time", nullable: true },
              duration: { type: "string", enum: ["once", "repeating", "forever"] }, duration_in_months: { type: "integer", nullable: true },
              name: { type: "string", nullable: true }, active: { type: "boolean" },
            },
          } } },
        },
        responses: {
          "200": { description: "The saved code." },
          "400": { description: "A field is invalid (`code_invalid`, `percent_off_invalid`, `sku_unknown`, …)." },
          "401": { $ref: "#/components/responses/Unauthorized" },
          "403": { $ref: "#/components/responses/Forbidden" },
        },
      },
      get: {
        tags: ["Catalogue"],
        operationId: "listCoupons",
        summary: "Discount codes",
        description: "Codes with their per-provider counterparts (Stripe coupon, Razorpay offer, store offer ids).",
        security: [{ bearerAuth: ["coupons:read"] }],
        parameters: [
          { $ref: "#/components/parameters/limit" },
          { $ref: "#/components/parameters/offset" },
          {
            name: "code", in: "query", required: false, schema: { type: "string" },
            description: "Filter by code.",
          },
        ],
        responses: {
          "200": {
            description: "A page of results.",
            content: { "application/json": { schema: { $ref: "#/components/schemas/PagedResponse" } } },
          },
          "401": { $ref: "#/components/responses/Unauthorized" },
          "403": { $ref: "#/components/responses/Forbidden" },
          "429": { $ref: "#/components/responses/RateLimited" },
          "500": { $ref: "#/components/responses/ServerError" },
        },
      },
    },
    "/paywall": {
      patch: {
        tags: ["Catalogue"],
        operationId: "updatePaywallCopy",
        summary: "Update named paywall copy fields",
        description: "Read-merge-write: the underlying upsert overwrites every column, so only the named `fields` change and every other column is preserved. Unknown keys are refused. Live immediately (no draft for these columns).",
        security: [{ bearerAuth: ["paywall:write"] }],
        requestBody: { required: true, content: { "application/json": { schema: { type: "object", required: ["fields"], properties: { fields: { type: "object", minProperties: 1 } } } } } },
        responses: {
          "200": { description: "OK.", content: { "application/json": { schema: { type: "object" } } } },
          "400": { description: "Refused — the detail says why.", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          "401": { $ref: "#/components/responses/Unauthorized" },
          "403": { $ref: "#/components/responses/Forbidden" },
        },
      },
      get: {
        tags: ["Catalogue"],
        operationId: "getPaywall",
        summary: "Paywall configuration",
        description: "What the SDK renders. Useful as a CI snapshot: diff it between deploys and an unintended change fails a check instead of reaching customers.",
        security: [{ bearerAuth: ["paywall:read"] }],
        responses: {
          "200": { description: "The paywall configuration.", content: { "application/json": { schema: { type: "object" } } } },
          "404": { description: "No paywall configured.", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          "401": { $ref: "#/components/responses/Unauthorized" },
          "403": { $ref: "#/components/responses/Forbidden" },
        },
      },
    },
    "/paywall/templates": {
      post: {
        tags: ["Catalogue"],
        operationId: "applyPaywallTemplate",
        summary: "Apply a gallery template to the draft",
        description: "Writes the DRAFT tree only; nothing buyers see changes until POST /paywall/workflow.",
        security: [{ bearerAuth: ["paywall:write"] }],
        requestBody: { required: true, content: { "application/json": { schema: { type: "object", required: ["slug"], properties: { slug: { type: "string" }, mode: { type: "string", enum: ["create", "update"], default: "create" } } } } } },
        responses: {
          "200": { description: "OK.", content: { "application/json": { schema: { type: "object" } } } },
          "400": { description: "Refused — the detail says why.", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          "401": { $ref: "#/components/responses/Unauthorized" },
          "403": { $ref: "#/components/responses/Forbidden" },
        },
      },
    },
    "/paywall/workflow": {
      put: {
        tags: ["Catalogue"],
        operationId: "savePaywallWorkflow",
        summary: "Save the draft workflow",
        description: "Validated server-side; validator messages are returned in `detail`.",
        security: [{ bearerAuth: ["paywall:write"] }],
        requestBody: { required: true, content: { "application/json": { schema: { type: "object", required: ["workflow"], properties: { workflow: { type: "object" } } } } } },
        responses: {
          "200": { description: "OK.", content: { "application/json": { schema: { type: "object" } } } },
          "400": { description: "Refused — the detail says why.", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          "401": { $ref: "#/components/responses/Unauthorized" },
          "403": { $ref: "#/components/responses/Forbidden" },
        },
      },
      post: {
        tags: ["Catalogue"],
        operationId: "publishPaywall",
        summary: "Publish the draft",
        description: "The only paywall call that changes what a buyer sees.",
        security: [{ bearerAuth: ["paywall:write"] }],
        responses: {
          "200": { description: "OK.", content: { "application/json": { schema: { type: "object" } } } },
          "400": { description: "Refused — the detail says why.", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          "401": { $ref: "#/components/responses/Unauthorized" },
          "403": { $ref: "#/components/responses/Forbidden" },
        },
      },
    },
    "/onboarding/state": {
      get: {
        tags: ["Catalogue"],
        operationId: "getOnboardingState",
        summary: "Onboarding state for the app",
        description: "The app's steps (passed/failed/blocked + evidence), plus the account owner's customer state for an account-scoped key.",
        security: [{ bearerAuth: ["onboarding:read"] }],
        responses: {
          "200": { description: "OK.", content: { "application/json": { schema: { type: "object" } } } },
          "401": { $ref: "#/components/responses/Unauthorized" },
          "403": { $ref: "#/components/responses/Forbidden" },
        },
      },
      patch: {
        tags: ["Catalogue"],
        operationId: "recordOnboardingStep",
        summary: "Record one onboarding step",
        description: "`passed` and `failed` require `evidence` (for failed: the observed failure — record it before healing); `blocked` requires `blocked_reason` from the closed set.",
        security: [{ bearerAuth: ["onboarding:write"] }],
        requestBody: { required: true, content: { "application/json": { schema: { type: "object", required: ["step_id", "status"], properties: { step_id: { type: "string" }, status: { type: "string", enum: ["passed", "failed", "blocked"] }, evidence: { type: "object" }, blocked_reason: { type: "string", enum: ["pending-provider-credential", "pending-account-api-key", "provider-api-unavailable", "pending-device-verify", "pending-webhook-roundtrip"] } } } } } },
        responses: {
          "200": { description: "OK.", content: { "application/json": { schema: { type: "object" } } } },
          "400": { description: "Refused — the detail says why.", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          "401": { $ref: "#/components/responses/Unauthorized" },
          "403": { $ref: "#/components/responses/Forbidden" },
        },
      },
    },
    "/allowance": {
      put: {
        tags: ["Catalogue"],
        operationId: "configureAllowance",
        summary: "Set a metered action's monthly free allowance",
        description: "Free uses per calendar month (UTC), then the listed consumable balances pay, in order. Pro users are never metered. Clients spend with the SDK (`allowance_spend`).",
        security: [{ bearerAuth: ["products:write"] }],
        requestBody: { required: true, content: { "application/json": { schema: { type: "object", required: ["sku", "free_per_month"], properties: { sku: { type: "string" }, free_per_month: { type: "integer", minimum: 0 }, credit_skus: { type: "array", items: { type: "string" } } } } } } },
        responses: {
          "200": { description: "OK.", content: { "application/json": { schema: { type: "object" } } } },
          "400": { description: "Refused — the detail says why.", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          "401": { $ref: "#/components/responses/Unauthorized" },
          "403": { $ref: "#/components/responses/Forbidden" },
        },
      },
    },
    "/allowance/refund": {
      post: {
        tags: ["Catalogue"],
        operationId: "refundAllowance",
        summary: "Give back one metered use",
        description: "For when YOUR server failed to deliver what the use paid for (e.g. a failed render). Idempotent: a second refund of the same key answers `refunded: false`. Never expose this scope to a client.",
        security: [{ bearerAuth: ["allowance:refund"] }],
        requestBody: { required: true, content: { "application/json": { schema: { type: "object", required: ["idempotency_key"], properties: { idempotency_key: { type: "string" } } } } } },
        responses: {
          "200": { description: "OK.", content: { "application/json": { schema: { type: "object", properties: { refunded: { type: "boolean" } } } } } },
          "400": { description: "Refused — the detail says why.", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          "401": { $ref: "#/components/responses/Unauthorized" },
          "403": { $ref: "#/components/responses/Forbidden" },
        },
      },
    },
    "/balances": {
      get: {
        tags: ["Customers"],
        operationId: "getBalances",
        summary: "A buyer's consumable balances",
        description: "Server-to-server. One entry per currency the buyer has held (a product's `grant_sku`, or its own sku). Strict by mode: `live` never includes a test purchase. A balance can be negative: a pack was refunded after its units were claimed.",
        security: [{ bearerAuth: ["balances:read"] }],
        parameters: [
          { name: "email", in: "query", required: true, schema: { type: "string" } },
          { name: "mode", in: "query", schema: { type: "string", enum: ["live", "test"], default: "live" } },
          { name: "sku", in: "query", schema: { type: "string" } },
        ],
        responses: {
          "200": { description: "OK.", content: { "application/json": { schema: { type: "object", properties: { email: { type: "string" }, mode: { type: "string" }, balances: { type: "array", items: { type: "object", properties: { sku: { type: "string" }, balance: { type: "integer" } } } } } } } } },
          "400": { description: "Refused — the detail says why.", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          "401": { $ref: "#/components/responses/Unauthorized" },
          "403": { $ref: "#/components/responses/Forbidden" },
        },
      },
    },
    "/balances/claim": {
      post: {
        tags: ["Customers"],
        operationId: "claimBalance",
        summary: "Move a buyer's units into your own ledger",
        description: "Server-to-server, exactly once per `idempotency_key`. `quantity` omitted claims everything available. A repeat of the same key answers `claimed: 0, duplicate: true` with `previously_claimed`. Never expose this scope to a client.",
        security: [{ bearerAuth: ["balances:write"] }],
        requestBody: { required: true, content: { "application/json": { schema: { type: "object", required: ["email", "sku", "idempotency_key"], properties: { email: { type: "string" }, sku: { type: "string" }, idempotency_key: { type: "string" }, quantity: { type: "integer", minimum: 1 }, mode: { type: "string", enum: ["live", "test"], default: "live" } } } } } },
        responses: {
          "200": { description: "OK.", content: { "application/json": { schema: { type: "object", properties: { claimed: { type: "integer" }, balance: { type: "integer" }, duplicate: { type: "boolean" }, previously_claimed: { type: "integer" } } } } } },
          "400": { description: "Refused — the detail says why.", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          "401": { $ref: "#/components/responses/Unauthorized" },
          "403": { $ref: "#/components/responses/Forbidden" },
          "409": { description: "`insufficient_balance` — asked for more than the buyer has.", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
        },
      },
    },
    "/sandbox/events": {
      post: {
        tags: ["Customers"],
        operationId: "fireSandboxEvent",
        summary: "Fire a sandbox event at a test subscriber",
        description: "The PayCraft sandbox is a built-in test provider: no provider account, no money. `purchase` (outcome `paid` or `failed`) starts a plan, a pack or a one-time product for a test subscriber; `renew`, `trial_end`, `payment_failed`, `cancel` (at period end) and `expire` move a sandbox subscription; `refund`, `dispute` and `dispute_won` act on a purchase (a pack's units move and the owner is alerted; a subscription's access is not changed by a refund, as with every provider). `advance` moves the clock: the subscriber's dates go back by `days` and whatever came due happens in order (a trial converts, each period that ran out renews, a cancelled plan ends). `reset` (no `email`) removes every sandbox subscriber, entitlement, unit and attempt of the app. Events go through the same handlers provider webhooks use. Test mode only: it proves your integration with PayCraft, not a provider's own behaviour.",
        security: [{ bearerAuth: ["subscribers:write"] }],
        requestBody: { required: true, content: { "application/json": { schema: { type: "object", required: ["action"], properties: { days: { type: "integer", minimum: 1, maximum: 3660, description: "`advance`: how far to move the clock." }, action: { type: "string", enum: ["purchase", "renew", "trial_end", "payment_failed", "cancel", "expire", "advance", "refund", "dispute", "dispute_won", "reset"] }, email: { type: "string" }, sku: { type: "string", description: "`purchase`: the product SKU." }, outcome: { type: "string", enum: ["paid", "failed"], default: "paid" }, purchase_id: { type: "string", description: "`refund`, `dispute`, `dispute_won`: the `purchase_id` a paid purchase returned." }, percent: { type: "integer", minimum: 1, maximum: 100, default: 100 } } } } } },
        responses: {
          "200": { description: "Recorded.", content: { "application/json": { schema: { type: "object", properties: { status: { type: "string" }, purchase_id: { type: "string" }, plan: { type: "string" }, current_period_end: { type: "string", nullable: true }, mode: { type: "string", enum: ["test"] } } } } } },
          "400": { description: "Refused — the detail says why.", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          "401": { $ref: "#/components/responses/Unauthorized" },
          "403": { $ref: "#/components/responses/Forbidden" },
          "404": { description: "No such product, or the email has no sandbox subscription.", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
        },
      },
    },
    "/subscribers/change-plan": {
      post: {
        tags: ["Customers"],
        operationId: "changeSubscriberPlan",
        summary: "Move a subscriber to another plan",
        description: "Server-to-server. Finds the subscriber's live subscription by email in this app and moves it to `plan` (another active product of the same app, same provider subscription — never a second checkout). Stripe: effective now, the prorated difference is invoiced (`effective: \"now\"`). Razorpay: at the end of the current cycle (`effective` = that date). Re-choosing the current plan while a change is scheduled cancels the scheduled change. Store subscriptions answer 501 (change it in the store). Never expose this scope to a client.",
        security: [{ bearerAuth: ["subscribers:write"] }],
        requestBody: { required: true, content: { "application/json": { schema: { type: "object", required: ["email", "plan"], properties: { email: { type: "string" }, plan: { type: "string", description: "Target product SKU" }, mode: { type: "string", enum: ["live", "test"], default: "live" } } } } } },
        responses: {
          "200": { description: "Changed.", content: { "application/json": { schema: { type: "object", properties: { plan: { type: "string" }, effective: { type: "string" }, cancelled: { type: "string" }, charge_status: { type: "string", enum: ["paid", "none", "unpaid"], description: "Stripe only. `paid`: the prorated difference was taken (see `charged`). `none`: nothing was charged (a smaller plan becomes a credit). `unpaid`: the invoice is open or the payment failed." }, charged: { type: "object", description: "Present only when `charge_status` is `paid`.", properties: { amount_minor: { type: "integer" }, currency: { type: "string" }, receipt_url: { type: "string", nullable: true } } } } } } } },
          "400": { description: "Refused — the detail says why.", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          "401": { $ref: "#/components/responses/Unauthorized" },
          "403": { $ref: "#/components/responses/Forbidden" },
          "404": { description: "No live subscription for that email in this mode (`no_subscription`), or unknown plan (`plan_not_found`).", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          "409": { description: "Same plan, a change already scheduled, a non-subscription or unpriced target, or provider not configured.", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          "501": { description: "Store subscription — changed in the store.", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          "502": { description: "The provider refused.", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
        },
      },
    },
    "/subscribers/cancel": {
      post: {
        tags: ["Customers"],
        operationId: "cancelSubscriber",
        summary: "Cancel a subscriber's plan at period end",
        description: "Server-to-server. Cancels the subscriber's live subscription at the end of the paid period (Stripe cancel_at_period_end, Razorpay cancel_at_cycle_end); access continues until `ends_at`. Store subscriptions answer 501. Never expose this scope to a client.",
        security: [{ bearerAuth: ["subscribers:write"] }],
        requestBody: { required: true, content: { "application/json": { schema: { type: "object", required: ["email"], properties: { email: { type: "string" }, mode: { type: "string", enum: ["live", "test"], default: "live" } } } } } },
        responses: {
          "200": { description: "Cancelled at period end.", content: { "application/json": { schema: { type: "object", properties: { cancelled: { type: "boolean" }, ends_at: { type: "string" } } } } } },
          "400": { description: "Refused — the detail says why.", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          "401": { $ref: "#/components/responses/Unauthorized" },
          "403": { $ref: "#/components/responses/Forbidden" },
          "404": { description: "No live subscription for that email in this mode.", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          "409": { description: "Already cancelling, or provider not configured.", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          "501": { description: "Store subscription — cancelled in the store.", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          "502": { description: "The provider refused.", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
        },
      },
    },
    "/security": {
      get: {
        tags: ["Security"],
        operationId: "getSecurity",
        summary: "Identity enforcement and what enforcing would refuse",
        description: "`mode` is off | warn | enforce; `effective_mode` is enforce once a warn `enforce_after` has passed. `would_refuse` counts, per surface, the requests an unverified device made that enforce would have refused (one per device, per surface, per UTC day) over 7 and 30 days. `installs` are active devices by SDK version (`null` = an SDK older than 3.1.0, which cannot send identity proof).",
        security: [{ bearerAuth: ["security:read"] }],
        responses: {
          "200": { description: "OK.", content: { "application/json": { schema: { $ref: "#/components/schemas/SecurityStatus" } } } },
          "401": { $ref: "#/components/responses/Unauthorized" },
          "403": { $ref: "#/components/responses/Forbidden" },
        },
      },
      put: {
        tags: ["Security"],
        operationId: "setSecurity",
        summary: "Set identity enforcement",
        description: "`enforce_after` applies only with `warn` (a past date means enforce now). Moving to enforce, or setting a date, while `would_refuse_7d` > 0 answers 409 until `confirm_would_refuse` equals that number — read it with GET first. Enforce removes premium from unverified devices.",
        security: [{ bearerAuth: ["security:write"] }],
        requestBody: { required: true, content: { "application/json": { schema: { type: "object", required: ["mode"], properties: { mode: { type: "string", enum: ["off", "warn", "enforce"] }, enforce_after: { type: "string", format: "date-time", nullable: true }, confirm_would_refuse: { type: "integer" } } } } } },
        responses: {
          "200": { description: "Saved — the status after the save.", content: { "application/json": { schema: { $ref: "#/components/schemas/SecurityStatus" } } } },
          "400": { description: "`unknown_mode`, `enforce_after_requires_warn`, `bad_enforce_after` or `unknown_tenant`.", content: { "application/json": { schema: { type: "object", properties: { error: { type: "string" } } } } } },
          "401": { $ref: "#/components/responses/Unauthorized" },
          "403": { $ref: "#/components/responses/Forbidden" },
          "409": { description: "`confirm_would_refuse` — echo `would_refuse_7d` to confirm.", content: { "application/json": { schema: { type: "object", properties: { error: { type: "string" }, would_refuse_7d: { type: "integer" } } } } } },
        },
      },
    },
    "/products/store-readiness": {
      get: {
        tags: ["Catalogue"],
        operationId: "getStoreReadiness",
        summary: "Are the native-store products sellable?",
        description: "Asked of the App Store and Google Play, per store, per product. 200 even when not ready.",
        security: [{ bearerAuth: ["products:read"] }],
        responses: {
          "200": { description: "OK.", content: { "application/json": { schema: { type: "object" } } } },
          "401": { $ref: "#/components/responses/Unauthorized" },
          "403": { $ref: "#/components/responses/Forbidden" },
        },
      },
    },
    "/attempts": {
      get: {
        tags: ["Payment attempts"],
        operationId: "listAttempts",
        summary: "Purchase attempts",
        description: "Every purchase attempt with its state, failure stage / class / code, provider and country, newest first. Filter state=failed&provider=stripe&country=IN to answer which attempts failed where.",
        security: [{ bearerAuth: ["subscribers:read"] }],
        parameters: [
          { $ref: "#/components/parameters/limit" },
          { $ref: "#/components/parameters/offset" },
          {
            name: "state", in: "query", required: false, schema: { type: "string", enum: ["started", "checkout_opened", "provider_result", "granted", "failed", "abandoned", "paid_not_granted"] },
            description: "started, checkout_opened, provider_result, granted, failed, abandoned or paid_not_granted.",
          },
          {
            name: "stage", in: "query", required: false, schema: { type: "string", enum: ["sdk", "server", "provider", "webhook", "entitlement"] },
            description: "The stage the attempt failed at: sdk, server, provider, webhook or entitlement.",
          },
          {
            name: "provider", in: "query", required: false, schema: { type: "string" },
            description: "Filter by provider.",
          },
          {
            name: "country", in: "query", required: false, schema: { type: "string" },
            description: "ISO 3166-1 alpha-2 country the attempt was made from.",
          },
          {
            name: "mode", in: "query", required: false, schema: { type: "string", enum: ["live", "test"] },
            description: "live or test.",
          },
          {
            name: "correlation", in: "query", required: false, schema: { type: "string", enum: ["exact", "inferred"] },
            description: "exact (the SDK named the attempt) or inferred (stitched from a provider key).",
          },
          {
            name: "since", in: "query", required: false, schema: { type: "string", format: "date-time" },
            description: "Inclusive lower bound on started_at.",
          },
          {
            name: "until", in: "query", required: false, schema: { type: "string", format: "date-time" },
            description: "Exclusive upper bound on started_at.",
          },
          {
            name: "user", in: "query", required: false, schema: { type: "string" },
            description: "The buyer's email. Matched on the attempt's hash; never stored or returned.",
          },
        ],
        responses: {
          "200": {
            description: "A page of results.",
            content: { "application/json": { schema: { $ref: "#/components/schemas/PagedResponse" } } },
          },
          "400": { description: "A filter or window that does not parse; the body names it.", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          "401": { $ref: "#/components/responses/Unauthorized" },
          "403": { $ref: "#/components/responses/Forbidden" },
          "429": { $ref: "#/components/responses/RateLimited" },
          "500": { $ref: "#/components/responses/ServerError" },
        },
      },
    },
    "/attempts/{id}": {
      get: {
        tags: ["Payment attempts"],
        operationId: "getAttempt",
        summary: "One attempt and its timeline",
        description: "By the attempt's row id or its attempt_id, with every attempt_events row oldest first: each stage transition and each failure's stage, class, code and message (at most 200 characters).",
        security: [{ bearerAuth: ["subscribers:read"] }],
        parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
        responses: {
          "200": { description: "The attempt with `events`.", content: { "application/json": { schema: { type: "object" } } } },
          "404": { description: "No such attempt on this tenant.", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          "400": { description: "A filter or window that does not parse; the body names it.", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          "401": { $ref: "#/components/responses/Unauthorized" },
          "403": { $ref: "#/components/responses/Forbidden" },
          "429": { $ref: "#/components/responses/RateLimited" },
          "500": { $ref: "#/components/responses/ServerError" },
        },
      },
    },
    "/payment-health": {
      get: {
        tags: ["Payment attempts"],
        operationId: "getPaymentHealth",
        summary: "Payment health aggregates",
        description: "Failure rate by stage, provider and country; abandon rate by step; paid-not-granted count; resume-reminder reach (scheduled / (scheduled + skipped for lack of notification permission)).",
        security: [{ bearerAuth: ["subscribers:read"] }],
        parameters: [
          {
            name: "since", in: "query", required: false, schema: { type: "string", format: "date-time" },
            description: "Inclusive lower bound (date or ISO-8601 instant). Default: 30 days before `until`.",
          },
          {
            name: "until", in: "query", required: false, schema: { type: "string", format: "date-time" },
            description: "Exclusive upper bound (date or ISO-8601 instant). Default: now.",
          },
          {
            name: "mode", in: "query", required: false, schema: { type: "string", enum: ["live", "test"] },
            description: "live (default) or test.",
          },
        ],
        responses: {
          "200": { description: "The aggregates plus the window actually used (`window.capped` when the plan's retention shortened it).", content: { "application/json": { schema: { type: "object" } } } },
          "400": { description: "A filter or window that does not parse; the body names it.", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          "401": { $ref: "#/components/responses/Unauthorized" },
          "403": { $ref: "#/components/responses/Forbidden" },
          "429": { $ref: "#/components/responses/RateLimited" },
          "500": { $ref: "#/components/responses/ServerError" },
        },
      },
    },
    "/funnel": {
      get: {
        tags: ["Payment attempts"],
        operationId: "getFunnel",
        summary: "Paywall funnel",
        description: "Distinct buyers at paywall_view, plan_select, checkout_start and purchase_success, with per-country and per-provider splits.",
        security: [{ bearerAuth: ["subscribers:read"] }],
        parameters: [
          {
            name: "since", in: "query", required: false, schema: { type: "string", format: "date-time" },
            description: "Inclusive lower bound (date or ISO-8601 instant). Default: 30 days before `until`.",
          },
          {
            name: "until", in: "query", required: false, schema: { type: "string", format: "date-time" },
            description: "Exclusive upper bound (date or ISO-8601 instant). Default: now.",
          },
          {
            name: "mode", in: "query", required: false, schema: { type: "string", enum: ["live", "test"] },
            description: "live (default) or test.",
          },
        ],
        responses: {
          "200": { description: "The aggregates plus the window actually used (`window.capped` when the plan's retention shortened it).", content: { "application/json": { schema: { type: "object" } } } },
          "400": { description: "A filter or window that does not parse; the body names it.", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          "401": { $ref: "#/components/responses/Unauthorized" },
          "403": { $ref: "#/components/responses/Forbidden" },
          "429": { $ref: "#/components/responses/RateLimited" },
          "500": { $ref: "#/components/responses/ServerError" },
        },
      },
    },
    "/webhooks": {
      get: {
        tags: ["Operations"],
        operationId: "listWebhooks",
        summary: "Inbound webhook deliveries",
        description: "Payloads are stored redacted, so this cannot leak customer or card detail. Filter status=failed to answer whether anything was dropped.",
        security: [{ bearerAuth: ["webhooks:read"] }],
        parameters: [
          { $ref: "#/components/parameters/limit" },
          { $ref: "#/components/parameters/offset" },
          {
            name: "provider", in: "query", required: false, schema: { type: "string" },
            description: "Filter by provider.",
          },
          {
            name: "status", in: "query", required: false, schema: { type: "string" },
            description: "Filter by status.",
          },
          {
            name: "event_type", in: "query", required: false, schema: { type: "string" },
            description: "Filter by event_type.",
          },
          {
            name: "mode", in: "query", required: false, schema: { type: "string" },
            description: "Filter by mode.",
          },
        ],
        responses: {
          "200": {
            description: "A page of results.",
            content: { "application/json": { schema: { $ref: "#/components/schemas/PagedResponse" } } },
          },
          "401": { $ref: "#/components/responses/Unauthorized" },
          "403": { $ref: "#/components/responses/Forbidden" },
          "429": { $ref: "#/components/responses/RateLimited" },
          "500": { $ref: "#/components/responses/ServerError" },
        },
      },
    },
    "/audit": {
      get: {
        tags: ["Operations"],
        operationId: "listAudit",
        summary: "Audit trail",
        description: "Includes this API's own actions (actor_type = api_key), so a key's activity is auditable by the same mechanism it uses to act.",
        security: [{ bearerAuth: ["audit:read"] }],
        parameters: [
          { $ref: "#/components/parameters/limit" },
          { $ref: "#/components/parameters/offset" },
          {
            name: "action", in: "query", required: false, schema: { type: "string" },
            description: "Filter by action.",
          },
          {
            name: "actor_type", in: "query", required: false, schema: { type: "string" },
            description: "Filter by actor_type.",
          },
        ],
        responses: {
          "200": {
            description: "A page of results.",
            content: { "application/json": { schema: { $ref: "#/components/schemas/PagedResponse" } } },
          },
          "401": { $ref: "#/components/responses/Unauthorized" },
          "403": { $ref: "#/components/responses/Forbidden" },
          "429": { $ref: "#/components/responses/RateLimited" },
          "500": { $ref: "#/components/responses/ServerError" },
        },
      },
    },
    "/readiness": {
      get: {
        tags: ["Readiness"],
        operationId: "getReadiness",
        summary: "Per-provider, per-mode readiness",
        description: [
          "Answers the question a deploy pipeline actually has: *can this app transact in test mode yet,",
          "and if not, what is missing?*",
          "",
          "Credentials are account-level — an app does not own a provider credential, it shares one — so",
          "key presence is resolved from the shared connection, while payment links and plans stay",
          "app-scoped.",
          "",
          "Rows that need human work carry `manual_steps` and `console_url`. `summary.needs_manual_action`",
          "counts them so a caller can branch without inspecting every row.",
        ].join("\n"),
        security: [{ bearerAuth: ["readiness:read"] }],
        responses: {
          "200": {
            description: "Readiness for every provider configured on the tenant.",
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/ReadinessResponse" },
                examples: {
                  mixed: {
                    summary: "PSPs green, stores awaiting a sandbox purchase",
                    value: {
                      tenant_id: "ba973ad0-8788-4c0f-89c8-1ff9533fa79f",
                      providers: [
                        {
                          provider: "stripe",
                          auth_kind: "key_pair",
                          is_active: true,
                          live_ready: true,
                          test_ready: true,
                          live_detail: "live key pk_live_51R…aVcn, 3 payment link(s)",
                          test_detail: "test key pk_test_51R…lnau, 21 payment link(s)",
                          test_mechanism: "test_api_key",
                          human_action: null,
                          manual_steps: null,
                          console_url: "https://dashboard.stripe.com/test/apikeys",
                        },
                        {
                          provider: "google_play",
                          auth_kind: "store",
                          is_active: true,
                          live_ready: true,
                          test_ready: false,
                          live_detail: "store credential attached",
                          test_detail:
                            "not yet proven — no sandbox purchase has reached PayCraft for this provider",
                          test_mechanism: "license_tester",
                          human_action:
                            "Play Console → Setup → License testing: add a tester Google account…",
                          manual_steps: [
                            "Play Console → your app → Setup → License testing",
                            "Add the tester's Google account under \"License testers\" and save",
                            "Testing → Internal testing → Testers: make sure that same account is on the track",
                            "On the device, sign in to Google Play with that account",
                            "Install the app FROM THE PLAY TRACK — license testing only applies to Play-delivered builds",
                            "Open the paywall and buy. A license tester is charged nothing",
                            "This row turns green automatically when that purchase reaches PayCraft",
                          ],
                          console_url: "https://play.google.com/console",
                        },
                      ],
                      summary: { total: 4, needs_manual_action: 2, live_ready: 4, test_ready: 2 },
                    },
                  },
                },
              },
            },
          },
          "401": { $ref: "#/components/responses/Unauthorized" },
          "403": { $ref: "#/components/responses/Forbidden" },
          "429": { $ref: "#/components/responses/RateLimited" },
          "500": { $ref: "#/components/responses/ServerError" },
        },
      },
    },
    "/sync": {
      get: {
        tags: ["Sync"],
        operationId: "getSyncDrift",
        summary: "Drift report — what a sync would do",
        description: [
          "Read-only. Returns every divergence between PayCraft and its providers, plus the",
          "`confirm_count` that `POST /v1/sync` requires.",
          "",
          "Call this first. The count you echo back is how the API knows you acted on a set someone",
          "actually saw.",
        ].join("\n"),
        security: [{ bearerAuth: ["products:read"] }],
        responses: {
          "200": {
            description: "The current drift set.",
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/DriftResponse" },
                examples: {
                  converged: {
                    summary: "Nothing to do",
                    value: { tenant_id: "ba97…", confirm_count: 0, findings: [] },
                  },
                  pending: {
                    summary: "A provider is missing its test artifacts",
                    value: {
                      tenant_id: "ba97…",
                      confirm_count: 1,
                      findings: [{ kind: "test-links-missing", subject: "provider:stripe" }],
                    },
                  },
                },
              },
            },
          },
          "401": { $ref: "#/components/responses/Unauthorized" },
          "403": { $ref: "#/components/responses/Forbidden" },
          "429": { $ref: "#/components/responses/RateLimited" },
          "503": { $ref: "#/components/responses/DriftIncomplete" },
        },
      },
      post: {
        tags: ["Sync"],
        operationId: "runSync",
        summary: "Run the sync drain",
        description: [
          "**Bulk-writes to live payment providers.** Creates and updates products, prices, payment",
          "links and subscription plans in every configured mode.",
          "",
          "Gated on `confirm_count`, which must equal the count from `GET /v1/sync`. A mismatch returns",
          "`409` rather than proceeding: the world changed between looking and acting, which is exactly",
          "when a bulk write to a billing provider should stop and ask again. The gate is kept for",
          "machine callers deliberately — nobody watching is when a mismatched count matters most.",
          "",
          "Idempotent in effect: a second run with nothing to do reports `synced: 0`.",
        ].join("\n"),
        security: [{ bearerAuth: ["products:sync"] }],
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: { $ref: "#/components/schemas/SyncRequest" },
              example: { confirm_count: 2 },
            },
          },
        },
        responses: {
          "200": {
            description:
              "The drain ran. Inspect `failed` and `skipped` — a 200 does not mean every provider succeeded.",
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/SyncResponse" },
                example: {
                  ok: true,
                  synced: 6,
                  priced_locales: 0,
                  skipped: [],
                  failed: [],
                  needs_human: [],
                  run_id: "9d780927-5974-43a0-bf6f-4e9e721ed2a3",
                },
              },
            },
          },
          "400": {
            description: "Malformed request body.",
            content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } },
          },
          "409": {
            description:
              "`confirm_count` does not match the current drift set. Re-read `GET /v1/sync` and retry with the new count.",
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/CountMismatch" },
                example: {
                  error: "count_mismatch",
                  expected: 3,
                  received: 2,
                  detail:
                    "The drift set changed — 3 item(s) now need attention. Re-read the report and confirm again.",
                  requiresConfirmation: true,
                },
              },
            },
          },
          "401": { $ref: "#/components/responses/Unauthorized" },
          "403": { $ref: "#/components/responses/Forbidden" },
          "429": { $ref: "#/components/responses/RateLimited" },
          "503": { $ref: "#/components/responses/DriftIncomplete" },
        },
      },
    },
  },
  components: {
    parameters: {
      limit: {
        name: "limit", in: "query", required: false,
        schema: { type: "integer", minimum: 1, maximum: 200, default: 50 },
        description: "Page size. Values above 200 are clamped, not rejected.",
      },
      offset: {
        name: "offset", in: "query", required: false,
        schema: { type: "integer", minimum: 0, default: 0 },
        description: "Rows to skip.",
      },
    },
    securitySchemes: {
      bearerAuth: {
        type: "http",
        scheme: "bearer",
        description:
          "A PayCraft secret key (`pcsk_…`). Create one under Settings → Developer API. Shown once at creation and stored only as a hash.",
      },
    },
    responses: {
      Unauthorized: {
        description:
          "Missing, malformed, unknown, revoked or expired key. All four are reported identically — distinguishing them would tell an attacker which guess was once real.",
        headers: {
          "WWW-Authenticate": { schema: { type: "string" }, description: 'Bearer realm="paycraft"' },
        },
        content: {
          "application/json": {
            schema: { $ref: "#/components/schemas/Error" },
            example: { error: "invalid_api_key" },
          },
        },
      },
      Forbidden: {
        description:
          "The key is valid but lacks the required scope. Retrying with the same key will never succeed.",
        content: {
          "application/json": {
            schema: { $ref: "#/components/schemas/Error" },
            example: { error: "insufficient_scope", detail: "this key does not carry 'products:sync'" },
          },
        },
      },
      RateLimited: {
        description: "Token bucket exhausted (120 requests, refilling at 1/second, per tenant).",
        content: {
          "application/json": {
            schema: { $ref: "#/components/schemas/Error" },
            example: { error: "rate_limited" },
          },
        },
      },
      DriftIncomplete: {
        description:
          "A provider was unreachable, so the true count is unknown. The API refuses rather than draining a partial set — an unknown count is not a zero count.",
        content: {
          "application/json": {
            schema: { $ref: "#/components/schemas/Error" },
            example: { error: "drift_incomplete", detail: "a provider was unreachable" },
          },
        },
      },
      ServerError: {
        description:
          "Server-side failure. The specific cause is logged server-side rather than returned — this " +
          "status is reachable without authenticating, so the body must not describe our infrastructure.",
        content: {
          "application/json": {
            schema: { $ref: "#/components/schemas/Error" },
            example: { error: "server_misconfigured", detail: "The API is not correctly configured. Contact support." },
          },
        },
      },
    },
    schemas: {
      SecurityStatus: {
        type: "object",
        required: ["mode", "effective_mode", "enforce_after", "can_edit", "would_refuse_7d", "would_refuse", "installs"],
        properties: {
          mode: { type: "string", enum: ["off", "warn", "enforce"] },
          effective_mode: { type: "string", enum: ["off", "warn", "enforce"] },
          enforce_after: { type: "string", format: "date-time", nullable: true },
          can_edit: { type: "boolean" },
          would_refuse_7d: { type: "integer" },
          would_refuse: {
            type: "array",
            items: { type: "object", properties: { surface: { type: "string" }, d7: { type: "integer" }, d30: { type: "integer" } } },
          },
          installs: {
            type: "array",
            items: {
              type: "object",
              properties: { sdk_version: { type: "string", nullable: true }, verified: { type: "integer" }, unverified: { type: "integer" } },
            },
          },
        },
      },
      Error: {
        type: "object",
        required: ["error"],
        properties: {
          error: { type: "string", description: "Stable machine-readable code." },
          detail: { type: "string", description: "Human-readable elaboration, when one helps." },
        },
      },
      CountMismatch: {
        allOf: [
          { $ref: "#/components/schemas/Error" },
          {
            type: "object",
            properties: {
              expected: { type: "integer", description: "The count the server sees now." },
              received: { type: ["integer", "null"], description: "The count you sent." },
              requiresConfirmation: { type: "boolean" },
            },
          },
        ],
      },
      PagedResponse: {
        type: "object",
        properties: {
          data: { type: "array", items: { type: "object" } },
          pagination: {
            type: "object",
            properties: {
              limit: { type: "integer" },
              offset: { type: "integer" },
              total: { type: ["integer", "null"] },
              has_more: { type: "boolean" },
            },
          },
        },
      },
      ProviderReadiness: {
        type: "object",
        properties: {
          provider: {
            type: "string",
            examples: ["stripe", "razorpay", "cashfree", "google_play", "app_store"],
          },
          auth_kind: {
            type: "string",
            enum: ["key_pair", "store"],
            description: "`store` providers are proven by evidence, not by configuration.",
          },
          is_active: { type: "boolean" },
          live_ready: { type: "boolean" },
          test_ready: { type: "boolean" },
          live_detail: { type: "string", description: "Why live_ready is what it is." },
          test_detail: { type: "string", description: "Why test_ready is what it is." },
          test_mechanism: {
            type: "string",
            enum: ["test_api_key", "license_tester", "sandbox_apple_id"],
            description: "How test mode is reached for this provider.",
          },
          human_action: {
            type: ["string", "null"],
            description: "One-line summary of the outstanding work. Null when the row is green.",
          },
          manual_steps: {
            type: ["array", "null"],
            items: { type: "string" },
            description:
              "Ordered steps for work no API can perform. Present only where a person must act.",
          },
          console_url: {
            type: ["string", "null"],
            format: "uri",
            description: "Where that work happens.",
          },
        },
      },
      ReadinessResponse: {
        type: "object",
        properties: {
          tenant_id: { type: "string", format: "uuid", description: "Derived from the key." },
          providers: { type: "array", items: { $ref: "#/components/schemas/ProviderReadiness" } },
          summary: {
            type: "object",
            properties: {
              total: { type: "integer" },
              needs_manual_action: {
                type: "integer",
                description: "Providers whose next step requires a person.",
              },
              live_ready: { type: "integer" },
              test_ready: { type: "integer" },
            },
          },
        },
      },
      DriftFinding: {
        type: "object",
        properties: {
          kind: {
            type: "string",
            enum: [
              "product-missing-at-provider",
              "paywall-not-published",
              "credential-mode-mismatch",
              "active-provider-no-credential",
              "no-test-credential",
              "test-links-missing",
              "active-provider-zero-links",
              "missing-currency-for-country",
            ],
          },
          subject: { type: "string", examples: ["provider:stripe", "product:cappy_plus_monthly"] },
        },
      },
      DriftResponse: {
        type: "object",
        properties: {
          tenant_id: { type: "string", format: "uuid" },
          confirm_count: {
            type: "integer",
            description: "Echo this back in POST /v1/sync.",
          },
          findings: { type: "array", items: { $ref: "#/components/schemas/DriftFinding" } },
        },
      },
      SyncRequest: {
        type: "object",
        required: ["confirm_count"],
        properties: {
          confirm_count: {
            type: "integer",
            minimum: 0,
            description: "Must equal the count from GET /v1/sync.",
          },
        },
      },
      SyncOutcome: {
        type: "object",
        properties: {
          subject: { type: "string" },
          ok: { type: "boolean" },
          skipped: { type: "boolean" },
          detail: { type: "string" },
        },
      },
      SyncResponse: {
        type: "object",
        properties: {
          ok: { type: "boolean" },
          synced: { type: "integer", description: "Product/provider pairs written." },
          priced_locales: { type: "integer" },
          skipped: {
            type: "array",
            items: { $ref: "#/components/schemas/SyncOutcome" },
            description: "Not a success. A provider that could not be used, with the reason.",
          },
          failed: { type: "array", items: { $ref: "#/components/schemas/SyncOutcome" } },
          needs_human: {
            type: "array",
            items: { $ref: "#/components/schemas/DriftFinding" },
            description: "Findings no automated drain can close.",
          },
          run_id: {
            type: "string",
            format: "uuid",
            description: "Correlation id. Every per-provider event is recorded against it.",
          },
        },
      },
    },
  },
} as const
