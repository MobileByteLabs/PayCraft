"use client"

import { useEffect, useState } from "react"
import type { checkoutOptionsFor } from "@/lib/razorpay-pay"
import { formatPrice } from "@/lib/hosted-checkout"
import { UpiDirect } from "./upi-direct"
import { PayShell } from "../../shell"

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
export function RazorpayPay({ options, embedded, onClose }: { options: Options; embedded?: boolean; onClose?: () => void }) {
  // "Use another method" from the UPI screen: every method Razorpay has, not the one already tried.
  const [anyMethod, setAnyMethod] = useState(false)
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
        prefill: anyMethod ? { ...options.prefill, method: undefined } : options.prefill,
        ...(options.display && !anyMethod ? { config: { display: options.display } } : {}),
        handler: () => {
          setState("paid")
          window.location.assign(options.successUrl)
        },
        modal: { ondismiss: () => (onClose ? onClose() : window.location.assign(options.cancelUrl)), escape: true },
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
  }, [options, direct, anyMethod, onClose])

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
        onFallback={() => {
          setAnyMethod(true)
          setDirect(false)
        }}
        embedded={embedded}
        onClose={onClose}
      />
    )
  }

  const link = "underline underline-offset-2 hover:text-ink-900"
  return (
    <PayShell label={options.description || null} embedded={embedded}>
      <h1 className="text-2xl font-semibold text-ink-900">{state === "paid" ? "Payment successful" : "Complete your payment"}</h1>
      {state === "paid" ? <p className="mt-2 text-ink-600">Redirecting…</p> : null}
      {state === "loading" ? <p className="mt-2 text-ink-600">Opening secure checkout…</p> : null}
      {state === "open" ? (
        <p className="mt-2 text-ink-600">
          Checkout closed?{" "}
          {onClose ? <button type="button" className={link} onClick={onClose}>Go back</button> : <a className={link} href={options.cancelUrl}>Go back</a>}
        </p>
      ) : null}
      {state === "failed" ? (
        <p className="mt-2 text-ink-600">
          Checkout could not open.{" "}
          <a className={link} href={options.shortUrl}>{options.oneTime ? "Try again" : "Pay on Razorpay"}</a>
        </p>
      ) : null}
    </PayShell>
  )
}
