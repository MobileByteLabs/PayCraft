export const dynamic = "force-dynamic"

import type { Metadata } from "next"
import { ownSite, safeReturnUrl } from "@/lib/hosted-checkout"
import { TrackOnce } from "../track"

export const metadata: Metadata = {
  title: "Checkout",
  robots: { index: false, follow: false },
}

/**
 * Where Stripe and Razorpay send the buyer after the hosted checkout (`paycraft_checkout=success|cancel`).
 * The way on to the app is a link the buyer presses, labelled with its host — never an automatic redirect,
 * so this page cannot be used to bounce someone to a site they did not choose.
 */
export default async function CheckoutDonePage(props: {
  searchParams: Promise<Record<string, string | string[] | undefined>>
}) {
  const sp = await props.searchParams
  const one = (k: string) => (typeof sp[k] === "string" ? (sp[k] as string) : "")
  const paid = one("paycraft_checkout") === "success"
  const back = safeReturnUrl(one("return_url"))
  if (back) back.searchParams.set("paycraft_checkout", paid ? "success" : "cancel")
  // Paid, and the way back is the app's own site (the one its paywall's terms live on): go there unasked.
  let auto = false
  if (paid && back && /^pk_[A-Za-z0-9_]{8,}$/.test(one("key"))) {
    try {
      const edge = process.env.NEXT_PUBLIC_SUPABASE_URL!.replace(/\/+$/, "")
      const res = await fetch(`${edge}/functions/v1/config?apiKey=${encodeURIComponent(one("key"))}`, {
        headers: { "x-paycraft-platform": "web" },
        signal: AbortSignal.timeout(5000),
      })
      if (res.ok) auto = ownSite(back, ((await res.json()) as { paywall?: Record<string, unknown> }).paywall)
    } catch {
      auto = false
    }
  }
  const retry = one("key") && one("sku")
    ? `/pay/checkout?key=${encodeURIComponent(one("key"))}&sku=${encodeURIComponent(one("sku"))}${
      one("return_url") ? `&return_url=${encodeURIComponent(one("return_url"))}` : ""
    }${one("mode") === "test" ? "&mode=test" : ""}`
    : null

  return (
    <main className="mx-auto flex min-h-screen max-w-md flex-col justify-center px-6">
      {/^pk_[A-Za-z0-9_]{8,}$/.test(one("key")) && one("sku") ? (
        <TrackOnce
          edge={process.env.NEXT_PUBLIC_SUPABASE_URL!.replace(/\/+$/, "")}
          apiKey={one("key")}
          test={one("key").startsWith("pk_test_") || one("mode") === "test"}
          name="paycraft_checkout_return"
          sku={one("sku")}
          reason={paid ? "success" : "cancel"}
        />
      ) : null}
      {auto && back ? <meta httpEquiv="refresh" content={`3;url=${back.toString()}`} /> : null}
      <h1 className="text-3xl font-semibold text-ink-900">{paid ? "Payment received" : "Payment not completed"}</h1>
      <p className="mt-3 text-ink-600">
        {paid
          ? auto
            ? `Your purchase is being switched on. Taking you back to ${back!.host}…`
            : "Your purchase is being switched on. It usually shows in the app within a minute; a receipt is on its way to your email."
          : "Nothing was charged. You can try again or pick another way to pay."}
      </p>
      <div className="mt-8 flex flex-col gap-3 sm:flex-row">
        {back ? (
          <a className="rounded-lg bg-ink-900 px-5 py-3 text-center font-semibold text-white" href={back.toString()}>
            {paid ? `Continue to ${back.host}` : `Back to ${back.host}`}
          </a>
        ) : null}
        {!paid && retry ? (
          <a className="rounded-lg border border-ink-300 px-5 py-3 text-center font-semibold text-ink-900" href={retry}>Try again</a>
        ) : null}
      </div>
      {!back ? (
        <p className="mt-8 text-sm text-ink-500">{paid ? "You can close this tab and return to the app." : "You can close this tab."}</p>
      ) : null}
    </main>
  )
}
