export const dynamic = "force-dynamic"

import type { Metadata } from "next"
import { safeReturnUrl } from "@/lib/hosted-checkout"
import { PayShell } from "../shell"
import { SandboxPay } from "./sandbox-pay"

export const metadata: Metadata = { title: "Test payment", robots: { index: false, follow: false } }

/**
 * The PayCraft sandbox's pay page: where `checkout-initiate` sends a buyer who chose "Test payment" (test mode
 * only). The tester picks what the payment does; `sandbox-event` records it the way a provider's webhook would.
 * Public like the hosted checkout — the publishable key in the link is the credential.
 */
export default async function SandboxPayPage(props: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const sp = await props.searchParams
  const one = (k: string) => (typeof sp[k] === "string" ? (sp[k] as string) : "")
  const key = one("key")
  const sku = one("sku")
  const email = one("email")
  if (!/^pk_[A-Za-z0-9_]{8,}$/.test(key) || !sku || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return (
      <PayShell>
        <h1 className="text-2xl font-semibold text-ink-900">This link is incomplete</h1>
        <p className="mt-2 text-ink-600">Return to the app and start the checkout again.</p>
      </PayShell>
    )
  }
  return (
    <PayShell label="PayCraft sandbox">
      <SandboxPay
        apiKey={key}
        sku={sku}
        email={email}
        attempt={/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,99}$/.test(one("attempt")) ? one("attempt") : null}
        edge={process.env.NEXT_PUBLIC_SUPABASE_URL!.replace(/\/+$/, "")}
        successUrl={safeReturnUrl(one("success_url"))?.toString() ?? null}
        cancelUrl={safeReturnUrl(one("cancel_url"))?.toString() ?? null}
      />
    </PayShell>
  )
}
