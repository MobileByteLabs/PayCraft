"use client"

import Link from "next/link"
import {
  AlertCircle,
  ArrowRight,
  Check,
  Clock,
  Sparkles,
} from "lucide-react"
import { useSearchParams } from "next/navigation"
import { useQuery } from "@tanstack/react-query"
import { useDashboard } from "@/components/app-providers"
import { QueryError, QueryLoading, unwrap } from "@/components/providers/query-state"
import { PlatformReachPanel } from "@/components/providers/platform-reach-panel"
import { PageHeader } from "@/components/ui/page-header"
import { Card, CardBody } from "@/components/ui/card"
import { Badge } from "@/components/ui/badge"
import {
  ModeReadiness,
  ModeReadinessSummary,
  type ProviderModeReadiness,
} from "@/components/providers/mode-readiness"
import { CountryPicker } from "@/components/providers/country-picker"
import {
  recommendationsFor,
  SUPPORTED_COUNTRIES,
  type ProviderRecommendation,
  type Tier,
} from "@/lib/provider-recommendations"
import {
  methodBrand,
  methodState,
  setupPathFor,
  type MethodState,
} from "@/lib/provider-method-state"

/**
 * Region-aware payment providers dashboard.
 *
 * Layout:
 *   1. Country picker / set-up nudge if the merchant hasn't picked yet.
 *   2. "Recommended for {country}" — methods tagged primary/secondary in
 *      provider-recommendations.ts, sorted with primary above secondary.
 *      Each card shows: brand, "why this for you", fee, current status
 *      (connected / configurable / coming soon).
 *   3. "For international customers" — methods tagged international.
 *      Same card shape, with an "audience" hint ("Indian customers" etc).
 *   4. "Coming soon" — disabled cards for unimplemented providers.
 *
 * URL params (read in the browser with useSearchParams):
 *   ?preview=US  — render as if the merchant were in US without actually
 *                  saving. Used by the country picker's "preview" rows.
 */
export function ProvidersOverview() {
  const { tenantId, supabase } = useDashboard()
  const searchParams = useSearchParams()
  const query = useQuery({
    queryKey: ["providers", tenantId, "overview"],
    queryFn: async () => {
      const [tenantRes, providersRes, paymentMethodsRes, stripeOauthRes, registryRes, readinessRes] =
        await Promise.all([
          supabase
            .from("tenants")
            .select("country_code")
            .eq("id", tenantId)
            .single<{ country_code: string | null }>(),
          // RESOLVED connectivity, not row existence. An app with no tenant_providers row still bills
          // through the account default, so `has(provider)` reported "Set up" on a perfectly connected
          // app — the connected-only-after-clicking-Manage symptom.
          supabase.rpc("tenant_providers_resolved_list", { p_tenant_id: tenantId }),
          supabase.rpc("tenant_payment_methods_list", { p_tenant_id: tenantId }),
          supabase
            .from("tenant_stripe_connect")
            .select("stripe_account_id")
            .eq("tenant_id", tenantId)
            .maybeSingle(),
          supabase
            .from("provider_method_registry")
            .select("method, provider, display_name, fee_percent, supports_subscription, supports_one_time")
            .order("fee_percent"),
          // PER-MODE readiness. `tenant_providers_resolved_list` above answers only "does this bill at
          // all?" — one boolean that reads `connected` for a provider with zero test payment links, so
          // the card looked healthy while no test purchase was possible.
          supabase.rpc("tenant_providers_mode_readiness", { p_tenant_id: tenantId }),
        ])
      return {
        country_code: unwrap(tenantRes)?.country_code ?? null,
        resolved: (unwrap(providersRes) ?? []) as any[],
        paymentMethods: (unwrap(paymentMethodsRes) ?? []) as any[],
        stripeOauth: unwrap(stripeOauthRes),
        registry: (unwrap(registryRes) ?? []) as any[],
        readiness: (unwrap(readinessRes) ?? []) as any[],
      }
    },
  })
  const data = query.data

  const savedCountry = data?.country_code ?? null
  const previewCountryRaw = searchParams.get("preview")?.toUpperCase() ?? null
  const isValidPreview =
    !!previewCountryRaw &&
    SUPPORTED_COUNTRIES.some((c) => c.code === previewCountryRaw)
  const previewCountry = isValidPreview ? previewCountryRaw : null
  const isPreview = !!previewCountry && previewCountry !== savedCountry
  const activeCountry = previewCountry ?? savedCountry

  const recommendations = recommendationsFor(activeCountry)

  type ResolvedProvider = {
    provider: string
    connected: boolean
    via_default: boolean
    label: string | null
  }
  const resolved = (data?.resolved ?? []) as ResolvedProvider[]
  const resolvedByProvider = new Map(resolved.map((r) => [r.provider, r]))
  const readinessRows = (data?.readiness ?? []) as ProviderModeReadiness[]
  const readinessByProvider = new Map(readinessRows.map((r) => [r.provider, r]))
  // Kept as a Set of CONNECTED providers so every downstream `has()` now means "bills through
  // something" rather than "has a row".
  const tenantProviders = new Set<string>(
    resolved.filter((r) => r.connected).map((r) => r.provider),
  )
  const tenantPaymentMethods = new Set<string>(
    (data?.paymentMethods ?? [])
      .filter((r: any) => r.enabled)
      .map((r: any) => r.method as string),
  )
  const stripeOAuthConnected = !!data?.stripeOauth
  const stateInputs = {
    tenantProviders,
    tenantPaymentMethods,
    stripeOAuthConnected,
  }

  const registry = new Map(
    (data?.registry ?? []).map((r: any) => [r.method, r]),
  )

  // method → provider comes from provider_method_registry, the table that already owns that
  // mapping. A hand-written switch here would be a second copy of it, and would silently miss any
  // provider added to the registry later — the same drift class as the hardcoded function list.
  const readinessForMethod = (method: string): ProviderModeReadiness | undefined => {
    const providerName = (registry.get(method) as { provider?: string } | undefined)?.provider
    return providerName ? readinessByProvider.get(providerName) : undefined
  }

  // Bucket the recommendations by tier so we can render each section.
  const byTier: Record<Tier, ProviderRecommendation[]> = {
    primary: [],
    secondary: [],
    international: [],
    coming_soon: [],
  }
  for (const rec of recommendations) {
    byTier[rec.tier].push(rec)
  }
  // Filter coming_soon further — if the method has graduated to
  // configurable in code, it shouldn't render as coming-soon anymore.
  byTier.coming_soon = byTier.coming_soon.filter(
    (r) => methodState(r.method, stateInputs) === "coming_soon",
  )

  const connectedCount = recommendations.filter(
    (r) => methodState(r.method, stateInputs) === "connected",
  ).length

  return (
    <div>
      <PageHeader
        title="Payment providers"
        subtitle="Connect at least one. The SDK's router auto-picks the cheapest eligible method per customer (country + currency + product type)."
        actions={
          query.isSuccess ? (
            <CountryPicker
              savedCountry={savedCountry}
              activeCountry={activeCountry}
              isPreview={isPreview}
            />
          ) : undefined
        }
      />

      <PlatformReachPanel />

      {query.isPending ? (
        <QueryLoading label="Loading payment providers…" rows={4} />
      ) : query.isError ? (
        <QueryError what="payment providers" error={query.error} onRetry={() => query.refetch()} />
      ) : (
        <>

      {/* Onboarding nudge if no country chosen yet */}
      {!savedCountry && (
        <div className="mb-6 rounded-xl border border-warning-200 bg-warning-50 p-4 flex items-start gap-3">
          <AlertCircle className="w-5 h-5 text-warning-600 flex-shrink-0 mt-0.5" />
          <div>
            <h3 className="text-sm font-bold text-ink-900">
              Pick your primary market
            </h3>
            <p className="text-xs text-ink-700 mt-0.5 leading-relaxed">
              Tell us where your business is registered so we can surface the
              providers that work best for you. Indian merchant? UPI Direct
              + Razorpay save you ~7% per Indian transaction vs Stripe. US
              merchant? Stripe is the universal default. Use the country
              picker above to get started.
            </p>
          </div>
        </div>
      )}

      {/* Preview banner */}
      {isPreview && (
        <div className="mb-6 rounded-xl border border-warning-200 bg-warning-50/60 p-3 text-xs text-warning-900 flex items-center gap-2">
          <Sparkles className="w-4 h-4 flex-shrink-0" />
          <span>
            <strong>Preview mode</strong> — showing what a merchant in{" "}
            <strong>
              {SUPPORTED_COUNTRIES.find((c) => c.code === previewCountry)?.name}
            </strong>{" "}
            would see. Your saved country (
            {savedCountry ?? "not set"}) hasn't changed.
          </span>
        </div>
      )}

      <ModeReadinessSummary rows={readinessRows} />

      {/* Connected summary */}
      {savedCountry && connectedCount > 0 && (
        <div className="mb-8 rounded-xl border border-emerald-200 bg-emerald-50 p-4 flex items-center justify-between gap-3">
          <div className="flex items-center gap-3">
            <div className="w-9 h-9 rounded-lg bg-white border border-emerald-200 flex items-center justify-center">
              <Check className="w-4 h-4 text-emerald-600" strokeWidth={3} />
            </div>
            <div>
              <h3 className="text-sm font-bold text-ink-900">
                {connectedCount} method{connectedCount === 1 ? "" : "s"} active
              </h3>
              <p className="text-xs text-emerald-700 mt-0.5">
                The router will pick the cheapest available method per customer
                automatically.
              </p>
            </div>
          </div>
          <Link
            href="/providers/routing"
            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-bold bg-white text-ink-700 border border-emerald-200 rounded-lg hover:bg-emerald-100 flex-shrink-0"
          >
            Override routing rules
            <ArrowRight className="w-3 h-3" />
          </Link>
        </div>
      )}

      {/* Native in-app billing — Google Play / App Store (required for mobile digital goods) */}
      <Section
        eyebrow="In-app billing (native app stores)"
        subtitle="Required for digital subscriptions inside Android/iOS apps. On Android the SDK routes digital checkout through Google Play Billing (Google Play Payments policy) instead of a web page; iOS uses StoreKit. Connect the store, then set each product's store product ID."
      >
        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          <StoreCard
            name="Google Play Billing"
            subtitle="Android in-app subscriptions"
            reason="Mandatory for digital goods on Android under Google Play's Payments policy. Connect your Play service account to auto-create/sync subscription products and let the SDK bill via Google Play instead of an external web page."
            href="/providers/google-play"
            connected={tenantProviders.has("google_play")}
            connectionLabel={resolvedByProvider.get("google_play")?.label ?? null}
            viaDefault={resolvedByProvider.get("google_play")?.via_default ?? false}
            readiness={readinessByProvider.get("google_play") ?? null}
          />
          <StoreCard
            name="App Store Connect"
            subtitle="iOS in-app subscriptions (StoreKit)"
            reason="Required for digital goods on iOS. Connect your App Store Connect API key (.p8) to auto-create/sync StoreKit subscription products."
            href="/providers/app-store"
            connected={tenantProviders.has("app_store")}
            connectionLabel={resolvedByProvider.get("app_store")?.label ?? null}
            viaDefault={resolvedByProvider.get("app_store")?.via_default ?? false}
            readiness={readinessByProvider.get("app_store") ?? null}
          />
        </div>
      </Section>

      {/* Tier 1+2: Recommended for {country} */}
      {(byTier.primary.length > 0 || byTier.secondary.length > 0) && (
        <Section
          eyebrow={
            activeCountry
              ? `Recommended for ${SUPPORTED_COUNTRIES.find((c) => c.code === activeCountry)?.name ?? activeCountry}`
              : "Recommended"
          }
          subtitle={
            activeCountry === "IN"
              ? "Indian-native methods first — much lower fees than cross-border Stripe."
              : activeCountry
                ? "Best for accepting payments from customers in your country."
                : "Universal defaults until you tell us where you operate."
          }
        >
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            {byTier.primary.map((r) => (
              <ProviderCard
                key={r.method}
                recommendation={r}
                state={methodState(r.method, stateInputs)}
                readiness={readinessForMethod(r.method)}
                feePercent={registry.get(r.method)?.fee_percent}
                supportsSubscription={
                  registry.get(r.method)?.supports_subscription
                }
                supportsOneTime={registry.get(r.method)?.supports_one_time}
              />
            ))}
            {byTier.secondary.map((r) => (
              <ProviderCard
                key={r.method}
                recommendation={r}
                state={methodState(r.method, stateInputs)}
                readiness={readinessForMethod(r.method)}
                feePercent={registry.get(r.method)?.fee_percent}
                supportsSubscription={
                  registry.get(r.method)?.supports_subscription
                }
                supportsOneTime={registry.get(r.method)?.supports_one_time}
                muted
              />
            ))}
          </div>
        </Section>
      )}

      {/* Tier 3: International customers */}
      {byTier.international.length > 0 && (
        <Section
          eyebrow="For international customers"
          subtitle="Add these if you have audiences outside your primary market."
        >
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            {byTier.international.map((r) => (
              <ProviderCard
                key={r.method}
                recommendation={r}
                state={methodState(r.method, stateInputs)}
                readiness={readinessForMethod(r.method)}
                feePercent={registry.get(r.method)?.fee_percent}
                supportsSubscription={
                  registry.get(r.method)?.supports_subscription
                }
                supportsOneTime={registry.get(r.method)?.supports_one_time}
              />
            ))}
          </div>
        </Section>
      )}

      {/* Tier 4: Coming soon */}
      {byTier.coming_soon.length > 0 && (
        <Section
          eyebrow="Coming soon"
          subtitle="On the roadmap — let us know which you'd use most via /webhooks → Feedback."
        >
          <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
            {byTier.coming_soon.map((r) => (
              <ComingSoonCard key={r.method} recommendation={r} />
            ))}
          </div>
        </Section>
      )}
        </>
      )}
    </div>
  )
}

function Section({
  eyebrow,
  subtitle,
  children,
}: {
  eyebrow: string
  subtitle?: string
  children: React.ReactNode
}) {
  return (
    <section className="mb-10 animate-slide-up">
      <div className="mb-4">
        <span className="text-xs font-bold uppercase tracking-wider text-ink-400">
          {eyebrow}
        </span>
        {subtitle && <p className="text-ink-500 text-sm mt-0.5">{subtitle}</p>}
      </div>
      {children}
    </section>
  )
}

function ProviderCard({
  recommendation,
  state,
  feePercent,
  supportsSubscription,
  supportsOneTime,
  muted = false,
  readiness,
}: {
  recommendation: ProviderRecommendation
  state: MethodState
  feePercent: number | undefined
  supportsSubscription: boolean | undefined
  supportsOneTime: boolean | undefined
  muted?: boolean
  readiness?: ProviderModeReadiness
}) {
  const brand = methodBrand(recommendation.method)
  const setupPath = setupPathFor(recommendation.method)
  const fee =
    typeof feePercent === "number" ? `${feePercent.toFixed(1)}% per txn` : null

  return (
    <Card
      className={`transition-all duration-200 ${
        muted ? "opacity-80" : ""
      } hover:-translate-y-0.5 hover:shadow-md ${
        state === "connected"
          ? "border-emerald-200 bg-emerald-50/30"
          : "border-ink-200"
      }`}
    >
      <CardBody className="p-5">
        <div className="flex items-start justify-between gap-3 mb-3">
          <div>
            <div className="flex items-center gap-2">
              <h3 className="text-base font-bold text-ink-900">{brand.name}</h3>
              {recommendation.audience && (
                <span className="text-[10px] font-bold uppercase tracking-tighter bg-ink-100 text-ink-600 px-1.5 py-0.5 rounded">
                  {recommendation.audience}
                </span>
              )}
            </div>
            {brand.subtitle && (
              <p className="text-[11px] text-ink-500 mt-0.5">{brand.subtitle}</p>
            )}
          </div>
          {state === "connected" ? (
            <Badge tone="success" dot>
              Active
            </Badge>
          ) : (
            <Badge tone="neutral">Setup</Badge>
          )}
        </div>

        <p className="text-xs text-ink-700 leading-relaxed mb-3">
          {recommendation.reason}
        </p>

        <div className="flex items-center gap-2 mb-4 text-[11px]">
          {fee && (
            <span
              className={`font-bold ${
                (feePercent ?? 0) === 0
                  ? "text-emerald-700"
                  : (feePercent ?? 0) < 2
                    ? "text-emerald-700"
                    : (feePercent ?? 0) < 3
                      ? "text-brand-700"
                      : "text-ink-600"
              }`}
            >
              {fee}
            </span>
          )}
          {supportsSubscription && (
            <span className="text-ink-400">· Subscriptions ✓</span>
          )}
          {supportsOneTime && !supportsSubscription && (
            <span className="text-ink-400">· One-time only</span>
          )}
        </div>

        {/* Per-mode state. Rendered only for providers the tenant actually has a row for —
            a recommendation the merchant has never touched has nothing to report yet. */}
        {readiness && <ModeReadiness r={readiness} />}

        {setupPath ? (
          <Link
            href={setupPath}
            className={`inline-flex items-center gap-1.5 text-xs font-bold px-3 py-1.5 rounded-lg transition-colors ${
              state === "connected"
                ? "bg-white text-ink-700 border border-ink-200 hover:bg-ink-50"
                : "bg-ink-900 text-white hover:bg-ink-800"
            }`}
          >
            {state === "connected" ? "Manage" : "Set up"}
            <ArrowRight className="w-3 h-3" />
          </Link>
        ) : (
          <span className="inline-flex items-center gap-1.5 text-xs font-bold text-ink-400 px-3 py-1.5">
            <Clock className="w-3 h-3" />
            Setup page coming soon
          </span>
        )}
      </CardBody>
    </Card>
  )
}

function StoreCard({
  name,
  subtitle,
  reason,
  href,
  connected,
  connectionLabel = null,
  viaDefault = false,
  readiness = null,
}: {
  name: string
  subtitle: string
  reason: string
  href: string
  connected: boolean
  /** Which connection this app bills through — the card states the effect, not just the state. */
  connectionLabel?: string | null
  /** True when this app inherits the account default rather than being pinned to a connection. */
  viaDefault?: boolean
  /**
   * PER-MODE readiness, added 2026-09-25. `tenant_providers_mode_readiness` was already being
   * fetched on this page but never reached these cards, so a store rendered one "Connected" badge
   * covering both modes. A provider is routinely live-ready and test-blocked at the same time,
   * and that is the single most confusing state in the product, so the card now shows the pair.
   */
  readiness?: { live_ready?: boolean; test_ready?: boolean } | null
}) {
  return (
    <Card
      className={`transition-all duration-200 hover:-translate-y-0.5 hover:shadow-md ${
        connected ? "border-emerald-200 bg-emerald-50/30" : "border-ink-200"
      }`}
    >
      <CardBody className="p-5">
        <div className="flex items-start justify-between gap-3 mb-3">
          <div>
            <h3 className="text-base font-bold text-ink-900">{name}</h3>
            <p className="text-[11px] text-ink-500 mt-0.5">{subtitle}</p>
          </div>
          {connected ? (
            <Badge tone="success" dot>
              Connected
            </Badge>
          ) : (
            <Badge tone="neutral">Setup</Badge>
          )}
        </div>

        {connected && connectionLabel && (
          // Naming the connection matters most in the via-default case: the app was never
          // configured and still bills, which reads as a mistake until you can see WHY.
          <p className="text-[11px] text-ink-500 mb-2">
            {viaDefault ? "Using account default" : "Using"}{" "}
            <span className="font-bold text-ink-700">{connectionLabel}</span>
          </p>
        )}

        {/* ── Live and Test, always as a PAIR ──────────────────────────────
            A store can be perfectly live-ready and permanently test-blocked,
            because neither Google Play nor the App Store exposes an API to
            enable sandbox. Test turns ready only when a real sandbox purchase
            reaches the webhook from a device.

            That row renders NEUTRAL with the words "manual step", never amber
            and never red. It is an outstanding action for a human, not a fault
            in the connection, and it can never clear from software: colouring
            it as a warning would leave this board crying wolf forever. */}
        {connected && (
          <div className="mb-4 grid grid-cols-2 gap-px overflow-hidden rounded-lg border border-ink-200 bg-ink-200">
            {[
              { mode: "Live", ready: readiness?.live_ready ?? false, manual: false },
              { mode: "Test", ready: readiness?.test_ready ?? false, manual: true },
            ].map((m) => (
              <div key={m.mode} className="bg-white px-3 py-2">
                <div className="font-mono text-[10px] font-semibold uppercase tracking-[0.08em] text-ink-400">
                  {m.mode}
                </div>
                <div className="mt-1 flex items-center gap-1.5">
                  <span
                    className={`h-1.5 w-1.5 rounded-full ${
                      m.ready ? "bg-success-500" : "bg-ink-300"
                    }`}
                  />
                  <span className="text-xs font-medium text-ink-700">
                    {m.ready ? "Ready" : m.manual ? "Manual step" : "Not ready"}
                  </span>
                </div>
              </div>
            ))}
          </div>
        )}

        <p className="text-xs text-ink-700 leading-relaxed mb-4">{reason}</p>

        <Link
          href={href}
          className={`inline-flex items-center gap-1.5 text-xs font-bold px-3 py-1.5 rounded-lg transition-colors ${
            connected
              ? "bg-white text-ink-700 border border-ink-200 hover:bg-ink-50"
              : "bg-ink-900 text-white hover:bg-ink-800"
          }`}
        >
          {connected ? "Manage" : "Connect"}
          <ArrowRight className="w-3 h-3" />
        </Link>
      </CardBody>
    </Card>
  )
}

function ComingSoonCard({
  recommendation,
}: {
  recommendation: ProviderRecommendation
}) {
  const brand = methodBrand(recommendation.method)
  return (
    <Card className="border-ink-100 bg-ink-50/40">
      <CardBody className="p-4">
        <div className="flex items-center gap-1.5 mb-1">
          <h3 className="text-sm font-bold text-ink-700">{brand.name}</h3>
        </div>
        {brand.subtitle && (
          <p className="text-[10px] text-ink-500 leading-relaxed">
            {brand.subtitle}
          </p>
        )}
        <div className="mt-2 inline-flex items-center gap-1 text-[10px] font-bold uppercase tracking-tighter bg-ink-100 text-ink-500 px-1.5 py-0.5 rounded">
          <Clock className="w-2.5 h-2.5" />
          Roadmap
        </div>
      </CardBody>
    </Card>
  )
}