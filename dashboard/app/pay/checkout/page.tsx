export const dynamic = "force-dynamic"

import type { Metadata } from "next"
import { headers } from "next/headers"
import { detectCustomerCountry } from "@/lib/customer-geo"
import { buildCheckoutView, inkOn, safeReturnUrl } from "@/lib/hosted-checkout"
import { CheckoutForm } from "./checkout-form"

export const metadata: Metadata = {
  title: "Checkout",
  robots: { index: false, follow: false },
}

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/
const COUNTRY = /^[A-Za-z]{2}$/

function DeadEnd({ title, body }: { title: string; body: string }) {
  return (
    <main className="mx-auto flex min-h-screen max-w-md flex-col justify-center px-6 text-center">
      <h1 className="text-2xl font-semibold text-ink-900">{title}</h1>
      <p className="mt-3 text-ink-600">{body}</p>
    </main>
  )
}

/**
 * Public on purpose (outside the signed-in dashboard group): an app sends its BUYER here.
 * See lib/hosted-checkout.ts for the link format and why the page decides nothing about providers itself.
 */
export default async function HostedCheckoutPage(props: {
  searchParams: Promise<Record<string, string | string[] | undefined>>
}) {
  const sp = await props.searchParams
  const one = (k: string) => (typeof sp[k] === "string" ? (sp[k] as string) : "")
  const key = one("key")
  const sku = one("sku")
  if (!/^pk_[A-Za-z0-9_]{8,}$/.test(key) || !sku) {
    return <DeadEnd title="This checkout link is incomplete" body="Go back to the app you were buying from and start the checkout again." />
  }

  // The buyer's country decides the currency and which ways to pay exist. `?country=` lets an app that
  // already knows it (or a tester) say so; otherwise it is this host's IP-geo header.
  const h = await headers()
  const country = COUNTRY.test(one("country")) ? one("country").toUpperCase() : detectCustomerCountry({ headers: h, url: "https://paycraft.invalid/" } as never)
  const test = key.startsWith("pk_test_") || one("mode") === "test"
  const edge = process.env.NEXT_PUBLIC_SUPABASE_URL!.replace(/\/+$/, "")
  const url = `${edge}/functions/v1/config?apiKey=${encodeURIComponent(key)}${country ? `&country=${country}` : ""}`
  let config: Record<string, unknown> | null = null
  try {
    const res = await fetch(url, {
      cache: "no-store",
      // /config prices on the Accept-Language country (the web SDK sends the visitor's the same way).
      headers: {
        "x-paycraft-platform": "web",
        ...(country ? { "accept-language": `en-${country}` } : {}),
        ...(test ? { "x-paycraft-mode": "test" } : {}),
      },
      signal: AbortSignal.timeout(10_000),
    })
    if (res.ok) config = await res.json()
  } catch {
    config = null
  }
  if (!config) {
    return <DeadEnd title="Checkout is not available right now" body="Nothing was charged. Go back to the app and try again in a moment." />
  }

  const view = buildCheckoutView(config, sku)
  if ("error" in view) {
    return <DeadEnd title="This plan is no longer on sale" body="Go back to the app to see the plans available now." />
  }

  const ink = inkOn(view.accent)
  const back = safeReturnUrl(one("return_url"))
  const soft = ink === "#FFFFFF" ? "rgba(255,255,255,0.72)" : "rgba(17,17,17,0.66)"
  const rule = ink === "#FFFFFF" ? "rgba(255,255,255,0.18)" : "rgba(17,17,17,0.14)"

  return (
    <main className="min-h-screen bg-white md:grid md:grid-cols-[minmax(0,5fr)_minmax(0,7fr)]">
      <section
        className="px-6 py-8 md:flex md:min-h-screen md:flex-col md:px-10 md:py-14 lg:px-16"
        style={{ backgroundColor: view.accent, color: ink }}
      >
        <p className="text-sm font-medium" style={{ color: soft }}>{view.brand}</p>
        <h1 className="mt-6 text-lg font-medium md:mt-16">{view.planName}</h1>
        <p className="mt-2 flex items-baseline gap-2">
          <span className="text-5xl font-semibold tabular-nums tracking-tight lg:text-6xl">{view.price}</span>
          {view.period ? <span style={{ color: soft }}>per {view.period}</span> : null}
        </p>
        <p className="mt-3 text-sm" style={{ color: soft }}>
          {view.trialDays > 0
            ? `Free for ${view.trialDays} days, then ${view.price} per ${view.period}. Cancel any time before then and pay nothing.`
            : view.period
            ? `Renews every ${view.period} until you cancel.`
            : view.accessWindow
            ? `One payment for ${view.accessWindow} of access. It does not renew.`
            : "One payment. It does not renew."}
        </p>
        {view.features.length > 0 ? (
          <ul className="mt-8 hidden space-y-3 border-t pt-8 text-sm md:block" style={{ borderColor: rule }}>
            {view.features.map((f) => (
              <li key={f} className="flex gap-3">
                <span aria-hidden="true">✓</span>
                <span>{f}</span>
              </li>
            ))}
          </ul>
        ) : null}
        <p className="mt-auto hidden pt-10 text-xs md:block" style={{ color: soft }}>
          You pay on the provider&apos;s own secure page. Your card and UPI details never reach {view.brand}.
        </p>
      </section>

      <section className="px-6 py-8 md:px-10 md:py-14 lg:px-16">
        <div className="mx-auto max-w-xl">
          <CheckoutForm
            apiKey={key}
            sku={view.sku}
            currency={view.currency}
            options={view.options}
            accent={view.accent}
            ink={ink}
            test={test}
            edge={edge}
            initialEmail={EMAIL.test(one("email")) ? one("email") : ""}
            returnUrl={back ? back.toString() : null}
            returnHost={back ? back.host : null}
            payLabel={view.trialDays > 0 ? `Start ${view.trialDays}-day free trial` : `Pay ${view.price}`}
            termsUrl={view.termsUrl}
            privacyUrl={view.privacyUrl}
            supportEmail={view.supportEmail}
          />
        </div>
      </section>
    </main>
  )
}
