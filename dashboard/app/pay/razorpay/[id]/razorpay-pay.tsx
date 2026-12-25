"use client"

import { useEffect, useState } from "react"
import type { checkoutOptionsFor } from "@/lib/razorpay-pay"
import { formatPrice } from "@/lib/hosted-checkout"
import { UpiDirect } from "./upi-direct"

type Options = ReturnType<typeof checkoutOptionsFor>

declare global {
  interface Window {
    // deno-lint-ignore no-explicit-any
    Razorpay?: new (o: Record<string, unknown>) => { open(): void; on(ev: string, fn: (e: any) => void): void }
  }
}

const CHECKOUT_JS = "https://checkout.razorpay.com/v1/checkout.js"

/**
 * Opens Razorpay Checkout over the stored subscription and sends the buyer back to the site:
 * paid → success URL, closed → cancel URL (both stored server-side by checkout-initiate).
 * If Checkout cannot load (blocked script, no JS), the buyer can still pay on Razorpay's own page.
 */
export function RazorpayPay({ options }: { options: Options }) {
  const [state, setState] = useState<"loading" | "open" | "paid" | "failed">("loading")
  // UPI is paid on this page (QR at once); Razorpay Checkout is what "Pay another way" opens.
  const [direct, setDirect] = useState(options.upiDirect !== null)

  useEffect(() => {
    if (direct) return
    let cancelled = false
    const start = () => {
      if (cancelled || !window.Razorpay) return setState("failed")
      const rzp = new window.Razorpay({
        key: options.key,
        ...options.target,
        description: options.description,
        prefill: options.prefill,
        ...(options.display ? { config: { display: options.display } } : {}),
        handler: () => {
          setState("paid")
          window.location.assign(options.successUrl)
        },
        modal: { ondismiss: () => window.location.assign(options.cancelUrl), escape: true },
      })
      rzp.open()
      setState("open")
    }
    if (window.Razorpay) start()
    else {
      const s = document.createElement("script")
      s.src = CHECKOUT_JS
      s.async = true
      s.onload = start
      s.onerror = () => !cancelled && setState("failed")
      document.body.appendChild(s)
    }
    return () => {
      cancelled = true
    }
  }, [options, direct])

  if (direct && options.upiDirect) {
    return (
      <UpiDirect
        apiKey={options.key}
        direct={options.upiDirect}
        title={options.description}
        price={formatPrice(options.upiDirect.amount, "INR", "en-IN")}
        recurring={!options.oneTime}
        successUrl={options.successUrl}
        cancelUrl={options.cancelUrl}
        onFallback={() => setDirect(false)}
      />
    )
  }

  return (
    <main style={{ maxWidth: 420, margin: "15vh auto", padding: "0 20px", fontFamily: "system-ui, sans-serif", textAlign: "center" }}>
      <h1 style={{ fontSize: 22 }}>{state === "paid" ? "Payment received" : options.oneTime ? "Complete your purchase" : "Complete your subscription"}</h1>
      {options.description ? <p style={{ color: "#555" }}>{options.description}</p> : null}
      {state === "paid" ? <p>Taking you back…</p> : null}
      {state === "failed" ? (
        <p>
          The payment window couldn&apos;t open here.{" "}
          <a href={options.shortUrl}>{options.oneTime ? "Try again" : "Pay on Razorpay instead"}</a>{options.oneTime ? "." : ", then return to the site."}
        </p>
      ) : null}
      {state === "loading" ? <p style={{ color: "#555" }}>Opening secure payment…</p> : null}
      {state === "open" ? (
        <p style={{ color: "#555" }}>
          Closed the payment window? <a href={options.cancelUrl}>Go back</a>
        </p>
      ) : null}
    </main>
  )
}
