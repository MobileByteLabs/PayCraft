"use client"

import { useCallback, useEffect, useRef, useState } from "react"
import qrcode from "qrcode-generator"
import { upiPaymentForm, upiStatus } from "@/lib/razorpay-pay"
import { PayShell, payButton, payInput } from "../../shell"

const CREATE = "https://api.razorpay.com/v1/payments/create/ajax"
const VALID_FOR_MS = 9 * 60_000 // Razorpay keeps a UPI request open for about ten minutes
const PHONE = /^(\+?91)?[6-9]\d{9}$/

type Phase =
  | { at: "phone" }
  | { at: "starting" }
  | { at: "scan"; link: string; statusUrl: string; until: number }
  | { at: "expired" }
  | { at: "paid" }
  | { at: "problem"; message: string }

/**
 * One read of Razorpay's payment-status URL. JSONP, as razorpay.js does it: the status URL of a mandate
 * answers no cross-origin fetch, but both kinds answer a script callback.
 */
function readStatus(url: string): Promise<unknown> {
  return new Promise((resolve) => {
    const name = `pcUpi${Math.random().toString(36).slice(2)}`
    const script = document.createElement("script")
    const done = (value: unknown) => {
      window.clearTimeout(timer)
      script.remove()
      delete (window as unknown as Record<string, unknown>)[name]
      resolve(value)
    }
    const timer = window.setTimeout(() => done(null), 8000)
    ;(window as unknown as Record<string, unknown>)[name] = done
    script.onerror = () => done(null)
    script.src = `${url}${url.includes("?") ? "&" : "?"}callback=${name}`
    document.body.appendChild(script)
  })
}

function qrSvg(text: string): string {
  const qr = qrcode(0, "M")
  qr.addData(text)
  qr.make()
  return qr.createSvgTag({ cellSize: 5, margin: 3, scalable: true })
}

/**
 * UPI without Razorpay Checkout's list: the page starts the UPI payment itself, shows its QR at once (and a
 * button that opens the buyer's UPI app on a phone), and watches Razorpay for the result.
 * Anything it cannot do — Razorpay refuses, the script is blocked — hands over to [onFallback], the full
 * Razorpay Checkout, so the buyer can always still pay.
 */
export function UpiDirect(props: {
  apiKey: string
  direct: { id: string; amount: number; email: string; contact: string | null; notes: Record<string, string> | null }
  title: string
  price: string
  recurring: boolean
  successUrl: string
  cancelUrl: string
  onFallback: () => void
  embedded?: boolean
  /** Inside the checkout page: go back to the method choice instead of leaving for the cancel address. */
  onClose?: () => void
}) {
  const { direct } = props
  const [contact, setContact] = useState(direct.contact ?? "")
  const [phase, setPhase] = useState<Phase>(direct.contact ? { at: "starting" } : { at: "phone" })
  const [phoneError, setPhoneError] = useState<string | null>(null)
  const started = useRef(false)

  const start = useCallback(async (phone: string) => {
    setPhase({ at: "starting" })
    try {
      const form = upiPaymentForm({ key: props.apiKey, id: direct.id, amount: direct.amount, email: direct.email, contact: phone, notes: direct.notes })
      const res = await fetch(`${CREATE}?key_id=${encodeURIComponent(props.apiKey)}`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams(form).toString(),
      })
      const body = (await res.json().catch(() => ({}))) as {
        data?: { intent_url?: string }
        request?: { url?: string }
        error?: { description?: string }
      }
      const link = body.data?.intent_url
      const statusUrl = body.request?.url
      if (!res.ok || !link || !statusUrl) {
        setPhase({ at: "problem", message: body.error?.description ?? "UPI could not be started for this payment." })
        return
      }
      setPhase({ at: "scan", link, statusUrl, until: Date.now() + VALID_FOR_MS })
    } catch {
      setPhase({ at: "problem", message: "Check your connection and try again." })
    }
  }, [props.apiKey, direct])

  // With a phone number already on file the QR is requested as the page opens.
  useEffect(() => {
    if (started.current || !direct.contact) return
    started.current = true
    void start(direct.contact)
  }, [direct.contact, start])

  // Watch Razorpay for the result while the QR is on screen.
  useEffect(() => {
    if (phase.at !== "scan") return
    let live = true
    const tick = async () => {
      if (!live) return
      if (Date.now() > phase.until) return setPhase({ at: "expired" })
      try {
        const state = upiStatus(await readStatus(phase.statusUrl))
        if (!live) return
        if (state === "paid") {
          setPhase({ at: "paid" })
          window.location.assign(props.successUrl)
          return
        }
        if (state === "failed") return setPhase({ at: "problem", message: "The payment was not completed. You have not been charged." })
      } catch {
        // a missed poll is not a failed payment
      }
      timer = window.setTimeout(tick, 3000)
    }
    let timer = window.setTimeout(tick, 3000)
    return () => {
      live = false
      window.clearTimeout(timer)
    }
  }, [phase, props.successUrl])

  const submitPhone = (e: React.FormEvent) => {
    e.preventDefault()
    const digits = contact.replace(/[\s-]/g, "")
    if (!PHONE.test(digits)) return setPhoneError("Enter a valid 10-digit mobile number.")
    setPhoneError(null)
    void start(digits.startsWith("+") ? digits : `+91${digits.slice(-10)}`)
  }

  const link = "text-sm text-ink-600 underline underline-offset-2 hover:text-ink-900"

  return (
    <PayShell label={props.title} embedded={props.embedded}>
      {phase.at === "phone" ? (
        <form onSubmit={submitPhone} noValidate>
          <h1 className="text-2xl font-semibold text-ink-900">Pay with UPI</h1>
          <label htmlFor="upi-phone" className="mt-6 block text-sm font-medium text-ink-800">Mobile number</label>
          <input
            id="upi-phone"
            type="tel"
            inputMode="tel"
            autoComplete="tel"
            autoFocus
            value={contact}
            onChange={(e) => {
              setContact(e.target.value)
              setPhoneError(null)
            }}
            placeholder="98765 43210"
            className={payInput}
          />
          <p className="mt-2 text-sm text-ink-500">Use the number linked to your UPI app.</p>
          {phoneError ? <p role="alert" className="mt-3 text-sm text-danger-700">{phoneError}</p> : null}
          <button type="submit" className={`mt-6 ${payButton}`}>Continue</button>
        </form>
      ) : null}

      {phase.at === "starting" ? (
        <>
          <h1 className="text-2xl font-semibold text-ink-900">Pay with UPI</h1>
          <p className="mt-3 text-ink-600">Preparing your QR code…</p>
        </>
      ) : null}

      {phase.at === "scan" ? (
        <>
          <h1 className="text-2xl font-semibold tabular-nums text-ink-900">{props.recurring ? "Set up UPI AutoPay" : `Pay ${props.price}`}</h1>
          <div className="hidden sm:block">
            <p className="mt-2 text-ink-600">Scan this code with any UPI app.</p>
            {/* eslint-disable-next-line @next/next/no-img-element -- an inline data URI, nothing to optimise */}
            <img
              alt="UPI QR code for this payment"
              className="mx-auto mt-6 w-60 rounded-xl border border-ink-200 bg-white p-2"
              src={`data:image/svg+xml;utf8,${encodeURIComponent(qrSvg(phase.link))}`}
            />
          </div>
          <p className="mt-2 text-ink-600 sm:hidden">Approve the payment in your UPI app, then return to this page.</p>
          <a href={phase.link} className={`mt-6 sm:hidden ${payButton}`}>Open UPI app</a>
          {props.apiKey.startsWith("rzp_test_") ? (
            <p className="mt-4 rounded-lg border border-warning-500/40 bg-warning-50 px-4 py-3 text-sm text-warning-700">
              Test mode. A real UPI app cannot pay this code; it completes by itself.
            </p>
          ) : null}
          <p role="status" className="mt-6 flex items-center justify-center gap-2 text-sm text-ink-500">
            <span className="h-2 w-2 animate-pulse rounded-full bg-ink-400" aria-hidden="true" />
            Waiting for payment
          </p>
        </>
      ) : null}

      {phase.at === "expired" ? (
        <>
          <h1 className="text-2xl font-semibold text-ink-900">QR code expired</h1>
          <p className="mt-2 text-ink-600">You have not been charged.</p>
          <button type="button" onClick={() => void start(contact || direct.contact || "")} className={`mt-6 ${payButton}`}>Get a new code</button>
        </>
      ) : null}

      {phase.at === "paid" ? (
        <>
          <h1 className="text-2xl font-semibold text-ink-900">Payment successful</h1>
          <p className="mt-2 text-ink-600">Redirecting…</p>
        </>
      ) : null}

      {phase.at === "problem" ? (
        <>
          <h1 className="text-2xl font-semibold text-ink-900">UPI is unavailable</h1>
          <p role="alert" className="mt-2 text-ink-600">{phase.message}</p>
          <button type="button" onClick={props.onFallback} className={`mt-6 ${payButton}`}>Use another method</button>
        </>
      ) : null}

      {phase.at === "paid" ? null : (
        <div className="mt-8 flex items-center justify-between border-t border-ink-100 pt-4">
          {phase.at === "problem" ? <span /> : <button type="button" onClick={props.onFallback} className={link}>Use another method</button>}
          {props.onClose
            ? <button type="button" onClick={props.onClose} className={link}>Back</button>
            : <a href={props.cancelUrl} className={link}>Cancel</a>}
        </div>
      )}
    </PayShell>
  )
}
