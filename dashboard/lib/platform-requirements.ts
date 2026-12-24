/**
 * Per-platform credential requirements — the "what do you give me to reach it" flow.
 *
 * Complaint this answers: when an app registers and a platform can't be reached, PayCraft must NOT
 * say "failed". It must say "iOS is not registered" and hand the operator the exact list of
 * credentials that would connect it, with where to get each and where to paste it. This registry is
 * that list. It is the PayCraft-shaped equivalent of what RevenueCat collects per App config
 * (App Store Connect API key, In-App Purchase key, shared secret / Play service-account JSON), and
 * it is consumed by the dashboard connect pages, the `paycraft_platform_status` MCP tool, and
 * `/idea-paycraft`'s reconcile banner so all three describe a missing platform identically.
 *
 * Pure data + types — no runtime deps, unit-testable, safe to import anywhere.
 */

export type Platform = "android" | "ios" | "web"

export interface CredentialRequirement {
  /** Stable key, e.g. "service_account_json". */
  key: string
  /** Operator-facing label. */
  label: string
  /** Where to obtain it. */
  where: string
  /** True when the platform cannot transact at all without it; false = recommended/optional. */
  required: boolean
}

export interface PlatformRequirements {
  platform: Platform
  label: string
  /** The provider(s) that back this platform in PayCraft. */
  providers: string[]
  /** Dashboard page that collects these credentials. */
  connect_path: string
  /** Ordered credentials to supply. */
  credentials: CredentialRequirement[]
  /** A propagation / timing caveat, when one applies. */
  note?: string
}

/** Human label for a platform. */
export function platformLabel(p: Platform): string {
  return p === "android" ? "Android (Google Play)" : p === "ios" ? "iOS / macOS (App Store)" : "Web"
}

/** provider id → the platform it sells on. Mirrors payment-health.ts so the two never diverge. */
export function platformForProvider(provider: string): Platform {
  return provider === "google_play" ? "android" : provider === "app_store" ? "ios" : "web"
}

/**
 * The connect flow for each platform. Native stores list their full credential set; `web` points at
 * connecting any one payment provider, since a single live PSP already makes the web lane sellable.
 */
export const PLATFORM_REQUIREMENTS: Record<Platform, PlatformRequirements> = {
  android: {
    platform: "android",
    label: platformLabel("android"),
    providers: ["google_play"],
    connect_path: "/providers/google-play",
    credentials: [
      {
        key: "service_account_json",
        label: "Google Play service-account JSON key",
        where:
          "Google Cloud → create a service account with Pub/Sub Editor + Monitoring Viewer, enable the " +
          "Android Publisher and Play Developer Reporting APIs, then invite its client_email in Play " +
          "Console with Manage store presence (needed to write products). Download its JSON key.",
        required: true,
      },
      {
        key: "package_name",
        label: "Android package name",
        where: "Play Console → your app → must match the applicationId in your build exactly.",
        required: true,
      },
    ],
    note:
      "After uploading, Google can take up to 36 hours to let the service account through the Play " +
      "Developer API — until then calls may return 'Invalid Play Store credentials'. This is " +
      "propagation, not a wrong key.",
  },
  ios: {
    platform: "ios",
    label: platformLabel("ios"),
    providers: ["app_store"],
    connect_path: "/providers/app-store",
    credentials: [
      {
        key: "iap_key_p8",
        label: "In-App Purchase key (SubscriptionKey_XXXXXXXXXX.p8) + Issuer ID + Key ID",
        where:
          "App Store Connect → Users and Access → Integrations → In-App Purchase. Required on StoreKit 2 " +
          "(SDK 5+) — without it transactions are not recorded.",
        required: true,
      },
      {
        key: "asc_api_key_p8",
        label: "App Store Connect API key (AuthKey_XXXXXXXXXX.p8) + Issuer ID + Key ID + Vendor number",
        where:
          "App Store Connect → Users and Access → Integrations → App Store Connect API, at least App " +
          "Manager access. Lets PayCraft import products and prices automatically.",
        required: false,
      },
      {
        key: "shared_secret",
        label: "App-specific shared secret",
        where: "App Store Connect → your app → App Information → App-Specific Shared Secret. StoreKit 1 receipt validation only.",
        required: false,
      },
      {
        key: "bundle_id",
        label: "iOS bundle id",
        where: "App Store Connect → your app → must match the bundle identifier in your Xcode target.",
        required: true,
      },
    ],
  },
  web: {
    platform: "web",
    label: platformLabel("web"),
    // Any one of these, connected and live, makes the web lane sellable. Listed so the flow can say
    // "connect a payment provider" rather than demanding a specific one.
    providers: ["stripe", "razorpay", "cashfree", "paypal", "paddle", "lemonsqueezy", "paystack", "btcpay", "midtrans", "flutterwave"],
    connect_path: "/providers",
    credentials: [
      {
        key: "payment_provider",
        label: "Connect one payment provider (Stripe, Razorpay, Cashfree, …)",
        where:
          "Providers page → connect a provider with its API keys. One live provider is enough to sell " +
          "on the web and for in-app web checkout; connect more to widen coverage.",
        required: true,
      },
    ],
  },
}

/** The requirements for a platform that isn't reachable yet. */
export function requirementsFor(platform: Platform): PlatformRequirements {
  return PLATFORM_REQUIREMENTS[platform]
}
