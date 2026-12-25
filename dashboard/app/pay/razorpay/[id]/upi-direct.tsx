"use client"

import { useCallback, useEffect, useRef, useState } from "react"
import qrcode from "qrcode-generator"
import { upiPaymentForm, upiStatus } from "@/lib/razorpay-pay"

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
        setPhase({ at: "problem", message: body.error?.description ?? "UPI could not start for this payment." })
        return
      }
      setPhase({ at: "scan", link, statusUrl, until: Date.now() + VALID_FOR_MS })
    } catch {
      setPhase({ at: "problem", message: "Could not reach the payment service. Check your connection." })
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
        if (state === "failed") return setPhase({ at: "problem", message: "The payment did not go through. Nothing was charged." })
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
    if (!PHONE.test(digits)) return setPhoneError("Enter the 10-digit mobile number linked to your UPI app.")
    setPhoneError(null)
    void start(digits.startsWith("+") ? digits : `+91${digits.slice(-10)}`)
  }

  const other = (
    <button type="button" onClick={props.onFallback} className="text-sm text-ink-600 underline">
      Pay another way
    </button>
  )

  return (
    <main className="mx-auto flex min-h-screen max-w-md flex-col justify-center px-6 py-10">
      <p className="text-sm text-ink-500">{props.title}</p>
      <h1 className="mt-1 text-3xl font-semibold tabular-nums text-ink-900">{props.recurring ? "Set up UPI AutoPay" : props.price}</h1>
      {props.recurring ? (
        <p className="mt-2 text-sm text-ink-500">Your UPI app shows the amount and the renewal you are approving.</p>
      ) : null}

      {phase.at === "phone" ? (
        <form onSubmit={submitPhone} noValidate className="mt-8">
          <label htmlFor="upi-phone" className="block text-sm font-medium text-ink-800">Mobile number</label>
          <input
            id="upi-phone"
            type="tel"
            inputMode="tel"
            autoComplete="tel"
            autoFocus
            value={contact}
            onChange={(e) => setContact(e.target.value)}
            placeholder="98765 43210"
            className="mt-2 block w-full rounded-lg border border-ink-300 px-4 py-3 text-base text-ink-900 placeholder:text-ink-400 focus:border-ink-900 focus:outline-none focus:ring-2 focus:ring-ink-900/15"
          />
          <p className="mt-2 text-sm text-ink-500">The number linked to your UPI app. Razorpay needs it to start the payment.</p>
          {phoneError ? <p role="alert" className="mt-3 text-sm text-danger-700">{phoneError}</p> : null}
          <button type="submit" className="mt-6 block w-full rounded-lg bg-ink-900 px-5 py-3.5 text-base font-semibold text-white">Show UPI QR</button>
        </form>
      ) : null}

      {phase.at === "starting" ? <p className="mt-8 text-ink-600">Getting your UPI QR…</p> : null}

      {phase.at === "scan" ? (
        <div className="mt-8">
          <div className="hidden sm:block">
            <div
              role="img"
              aria-label="UPI QR code for this payment"
              className="mx-auto w-64 rounded-xl border border-ink-200 bg-white p-2"
              dangerouslySetInnerHTML={{ __html: qrSvg(phase.link) }}
            />
            <p className="mt-4 text-center text-ink-700">Scan with any UPI app and approve the payment.</p>
          </div>
          <a
            href={phase.link}
            className="block w-full rounded-lg bg-ink-900 px-5 py-3.5 text-center text-base font-semibold text-white sm:mt-6 sm:border sm:border-ink-300 sm:bg-white sm:text-ink-900"
          >
            Open my UPI app
          </a>
          <p className="mt-3 text-center text-sm text-ink-500 sm:hidden">Approve the payment in your UPI app, then come back here.</p>
          <p role="status" className="mt-6 text-center text-sm text-ink-500">Waiting for your payment. This page moves on by itself.</p>
        </div>
      ) : null}

      {phase.at === "expired" ? (
        <div className="mt-8">
          <p className="text-ink-700">This QR has expired. Nothing was charged.</p>
          <button type="button" onClick={() => void start(contact || direct.contact || "")} className="mt-4 block w-full rounded-lg bg-ink-900 px-5 py-3.5 text-base font-semibold text-white">Get a new QR</button>
        </div>
      ) : null}

      {phase.at === "paid" ? <p className="mt-8 text-ink-700">Payment received. Taking you back…</p> : null}

      {phase.at === "problem" ? (
        <div className="mt-8">
          <p role="alert" className="rounded-lg border border-danger-500/40 bg-danger-50 px-4 py-3 text-sm text-danger-700">{phase.message}</p>
          <button type="button" onClick={props.onFallback} className="mt-4 block w-full rounded-lg bg-ink-900 px-5 py-3.5 text-base font-semibold text-white">Pay another way</button>
        </div>
      ) : null}

      <div className="mt-8 flex items-center justify-between">
        {phase.at === "problem" || phase.at === "paid" ? <span /> : other}
        <a href={props.cancelUrl} className="text-sm text-ink-600 underline">Cancel</a>
      </div>
      <p className="mt-8 text-xs text-ink-400">Payments are processed by Razorpay. Your UPI PIN is entered only in your own UPI app.</p>
    </main>
  )
}
