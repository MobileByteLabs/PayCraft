export const dynamic = "force-dynamic"

import type { Metadata } from "next"
import { headers } from "next/headers"
import { CheckCircle2, XCircle } from "lucide-react"
import { ownSite, safeReturnUrl } from "@/lib/hosted-checkout"
import { PayShell, payButton, payButtonQuiet } from "../../shell"
import { TrackOnce } from "../track"

export const metadata: Metadata = {
  title: "Checkout",
  robots: { index: false, follow: false },
}

/**
 * Where Stripe and Razorpay send the buyer after the hosted checkout (`paycraft_checkout=success|cancel`).
 *
 * After a payment the buyer goes back to the app by itself — but only to the app's OWN site: the `return_url`
 * when it is on the site the app registered (lib/hosted-checkout.ts#ownSite), or that site itself when the
 * checkout link carried no address. Any other address stays a button the buyer presses, so this page cannot
 * be used to bounce someone to a site they did not choose.
 */
export default async function CheckoutDonePage(props: {
  searchParams: Promise<Record<string, string | string[] | undefined>>
}) {
  const sp = await props.searchParams
  const one = (k: string) => (typeof sp[k] === "string" ? (sp[k] as string) : "")
  const paid = one("paycraft_checkout") === "success"
  const key = /^pk_[A-Za-z0-9_]{8,}$/.test(one("key")) ? one("key") : ""
  const test = key.startsWith("pk_test_") || one("mode") === "test"
  const edge = process.env.NEXT_PUBLIC_SUPABASE_URL!.replace(/\/+$/, "")

  let app: { name: string | null; site: URL | null; paywall: Record<string, unknown> } = { name: null, site: null, paywall: {} }
  if (key) {
    try {
      const res = await fetch(`${edge}/functions/v1/config?apiKey=${encodeURIComponent(key)}`, {
        headers: { "x-paycraft-platform": "web" },
        signal: AbortSignal.timeout(5000),
      })
      if (res.ok) {
        const c = (await res.json()) as { app_name?: string; site_url?: string; paywall?: Record<string, unknown> }
        app = { name: c.app_name ?? null, site: safeReturnUrl(c.site_url), paywall: c.paywall ?? {} }
      }
    } catch {
      // no config: the page still tells the buyer what happened
    }
  }

  const selfHost = ((await headers()).get("host") ?? "").split(":")[0]
  const asked = safeReturnUrl(one("return_url"))
  const trusted = ownSite(asked, { site_url: app.site?.toString(), ...app.paywall }, selfHost)
  // Where "back" is: the address the link asked for, else the app's own site.
  const back = asked ?? app.site
  const auto = paid && back !== null && (asked ? trusted : true)
  if (back) back.searchParams.set("paycraft_checkout", paid ? "success" : "cancel")

  const retry = key && one("sku")
    ? `/pay/checkout?key=${encodeURIComponent(key)}&sku=${encodeURIComponent(one("sku"))}${
      one("return_url") ? `&return_url=${encodeURIComponent(one("return_url"))}` : ""
    }${one("mode") === "test" ? "&mode=test" : ""}`
    : null

  return (
    <PayShell label={app.name}>
      {key && one("sku") ? (
        <TrackOnce edge={edge} apiKey={key} test={test} name="paycraft_checkout_return" sku={one("sku")} reason={paid ? "success" : "cancel"} />
      ) : null}
      {auto && back ? <meta httpEquiv="refresh" content={`3;url=${back.toString()}`} /> : null}

      {paid ? (
        <CheckCircle2 className="h-10 w-10 text-success-600" aria-hidden="true" />
      ) : (
        <XCircle className="h-10 w-10 text-ink-400" aria-hidden="true" />
      )}
      <h1 className="mt-4 text-2xl font-semibold text-ink-900">{paid ? "Payment successful" : "Payment not completed"}</h1>
      <p className="mt-2 text-ink-600">
        {paid
          ? auto
            ? `Your purchase is active. Returning you to ${back!.host}…`
            : "Your purchase is active. A receipt has been sent to your email."
          : "You have not been charged."}
      </p>

      <div className="mt-6 space-y-3">
        {paid && back ? <a className={payButton} href={back.toString()}>Continue to {back.host}</a> : null}
        {!paid && retry ? <a className={payButton} href={retry}>Try again</a> : null}
        {!paid && back ? <a className={payButtonQuiet} href={back.toString()}>Back to {back.host}</a> : null}
      </div>
      {!back ? <p className="mt-6 text-sm text-ink-500">You can close this page.</p> : null}
    </PayShell>
  )
}
