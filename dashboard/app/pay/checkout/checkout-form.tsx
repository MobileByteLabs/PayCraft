"use client"

import { useEffect, useId, useState } from "react"
import { Banknote, Bitcoin, CreditCard, Landmark, QrCode, Smartphone, Wallet } from "lucide-react"
import type { PaymentOption } from "@/lib/hosted-checkout"
import { track } from "./track"
import { RazorpayPay } from "../razorpay/[id]/razorpay-pay"
import type { checkoutOptionsFor } from "@/lib/razorpay-pay"
import { formatPrice } from "@/lib/hosted-checkout"

const ICON: Record<string, typeof CreditCard> = {
  upi: Smartphone,
  card: CreditCard,
  netbanking: Landmark,
  wallet: Wallet,
  apple_pay: Smartphone,
  google_pay: Smartphone,
  paypal: Wallet,
  bank_transfer: Landmark,
  mobile_money: Banknote,
  qr: QrCode,
  crypto: Bitcoin,
}

// Brand marks in /public/pay-icons (simple-icons, CC0; UPI and RuPay from Wikimedia Commons). An id with no
// mark falls back to the lucide glyph (methods) or plain text (card networks) — never a broken image.
const MARKS = new Set(["stripe", "razorpay", "upi", "paypal", "paddle", "lemonsqueezy", "applepay", "googlepay", "bitcoin", "visa", "mastercard", "americanexpress", "rupay", "phonepe", "paytm"])
const METHOD_MARK: Record<string, string> = { apple_pay: "applepay", google_pay: "googlepay", paypal: "paypal", crypto: "bitcoin", upi: "upi" }
const brandMark = (name: string) => name.toLowerCase().replace(/[^a-z]/g, "")

/** A brand mark at a fixed height (wordmarks like UPI and RuPay keep their own width). */
function Mark({ id, label, className }: { id: string; label: string; className: string }) {
  // eslint-disable-next-line @next/next/no-img-element -- tiny static SVGs; next/image adds nothing here
  return <img src={`/pay-icons/${id}.svg`} alt={label} className={className} loading="lazy" />
}

/** The option's own logo in a fixed tile, so every row starts on the same edge. */
function OptionLogo({ option }: { option: PaymentOption }) {
  return (
    <span className="flex h-10 w-14 shrink-0 items-center justify-center rounded-lg border border-ink-200 bg-white">
      {MARKS.has(option.id)
        ? <Mark id={option.id} label="" className={option.id === "upi" ? "h-4 w-auto" : "h-5 w-5"} />
        : <span className="text-sm font-semibold text-ink-700">{option.name.slice(0, 2)}</span>}
    </span>
  )
}

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/
const PHONE = /^(\+?91)?[6-9]\d{9}$/
const RAZORPAY_METHODS = new Set(["card", "netbanking", "wallet"])

/** What the buyer is told when the server refuses — the server's own code, in their words. */
function reasonFor(status: number, error: string): string {
  if (status === 429) return "Too many attempts. Please wait a minute and try again."
  if (error === "upi_needs_inr") return "UPI is available for payments in rupees only. Choose another method."
  if (error === "product_not_found") return "This plan is no longer available."
  if (error.startsWith("razorpay:") || error.startsWith("stripe:")) {
    return "This method is unavailable right now. Choose another method or try again."
  }
  return "Checkout could not start. You have not been charged."
}

export function CheckoutForm(props: {
  apiKey: string
  sku: string
  currency: string
  options: PaymentOption[]
  accent: string
  ink: string
  test: boolean
  edge: string
  initialEmail: string
  returnUrl: string | null
  returnHost: string | null
  payLabel: string
  amountMinor: number
  locale: string
  /** "month", "year"… or null for a one-time purchase. */
  period: string | null
  trial: boolean
  termsUrl: string | null
  privacyUrl: string | null
  supportEmail: string | null
}) {
  const { options } = props
  // Leaving without paying tells the site so, the same way a cancelled provider checkout does.
  const cancelHref = (() => {
    if (!props.returnUrl) return null
    const u = new URL(props.returnUrl)
    u.searchParams.set("paycraft_checkout", "cancel")
    return u.toString()
  })()
  const emailId = useId()
  const [email, setEmail] = useState(props.initialEmail)
  const [picked, setPicked] = useState(options[0]?.id ?? "")
  const [phone, setPhone] = useState("")
  // Within Razorpay the buyer picks the method HERE, once; Razorpay then opens on it instead of asking again.
  const [method, setMethod] = useState<string | null>(null)
  // The pay step (UPI QR, or Razorpay on the chosen method), shown in place of this form: no second page.
  const [payStep, setPayStep] = useState<ReturnType<typeof checkoutOptionsFor> | null>(null)
  const viaRazorpay = (o: PaymentOption) => o.via === "razorpay" && o.checkout === "server"
  // Razorpay starts a UPI payment, and opens on a chosen method, only with the buyer's number (rupee checkouts).
  const wantsPhone = (o: PaymentOption) => viaRazorpay(o) && props.currency === "INR"
  const methodsOf = (o: PaymentOption) => (viaRazorpay(o) && o.id !== "upi" ? o.methods.filter((m) => RAZORPAY_METHODS.has(m.id)) : [])
  const methodFor = (o: PaymentOption) => methodsOf(o).find((m) => m.id === method)?.id ?? methodsOf(o)[0]?.id ?? null
  const phoneId = useId()
  // A code the buyer holds: hidden until asked for, checked by the server when they pay.
  const codeId = useId()
  const [codeOpen, setCodeOpen] = useState(false)
  const [code, setCode] = useState("")
  // What the server said the code gives, for the code as typed; cleared when the code changes.
  const [applied, setApplied] = useState<{ code: string; percent: number; duration: string; months: number | null } | null>(null)
  const [checking, setChecking] = useState(false)
  const discountedPrice = applied ? formatPrice(Math.floor((props.amountMinor * (100 - applied.percent)) / 100), props.currency, props.locale) : null
  // How long the discount lasts, in the buyer's words (a one-time purchase needs no qualifier).
  const lasts = !applied || !props.period
    ? ""
    : applied.duration === "forever"
    ? ` every ${props.period}`
    : applied.duration === "repeating" && applied.months
    ? ` for ${applied.months} month${applied.months === 1 ? "" : "s"}`
    : " for the first payment"

  async function applyCode() {
    const coupon = code.trim().toUpperCase()
    const option = options.find((o) => o.id === picked)
    if (!coupon || !option) return
    if (!EMAIL.test(email.trim())) {
      setProblem("Enter your email address first.")
      return
    }
    setChecking(true)
    setProblem(null)
    try {
      const res = await fetch(`${props.edge}/functions/v1/checkout-initiate?apiKey=${encodeURIComponent(props.apiKey)}`, {
        method: "POST",
        headers: { "content-type": "application/json", ...(props.test ? { "x-paycraft-mode": "test" } : {}) },
        body: JSON.stringify({
          sku: props.sku, currency: props.currency, provider: option.id,
          customer: { email: email.trim().toLowerCase() }, coupon_code: coupon, coupon_check: true,
        }),
      })
      const body = (await res.json().catch(() => ({}))) as { coupon?: { code: string; percent_off: number; duration: string; duration_in_months: number | null }; message?: string }
      if (res.ok && body.coupon) {
        setApplied({ code: body.coupon.code, percent: body.coupon.percent_off, duration: body.coupon.duration, months: body.coupon.duration_in_months })
      } else {
        setApplied(null)
        setProblem(body.message ?? "This code cannot be used.")
      }
    } catch {
      setProblem("Check your connection and try again.")
    }
    setChecking(false)
  }
  const [busy, setBusy] = useState(false)
  const [problem, setProblem] = useState<string | null>(null)
  const say = (name: Parameters<typeof track>[3], provider?: string) =>
    track(props.edge, props.apiKey, props.test, name, { sku: props.sku, currency: props.currency, provider })

  // The page was seen, and which ways to pay it offered (none = the buyer could not pay here).
  useEffect(() => {
    track(props.edge, props.apiKey, props.test, "paycraft_paywall_view", { sku: props.sku, currency: props.currency })
    track(props.edge, props.apiKey, props.test, "paycraft_provider_view", {
      sku: props.sku,
      currency: props.currency,
      reason: options.map((o) => o.id).join(",").slice(0, 100) || "none",
    })
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once per page view
  }, [])

  if (options.length === 0) {
    return (
      <div>
        <h2 className="text-2xl font-semibold text-ink-900">Payment is unavailable</h2>
        <p className="mt-3 text-ink-600">
          No payment method is available for {props.currency} in your region.
          {props.supportEmail ? " Contact " : " Please contact support."}
          {props.supportEmail ? (
            <a className="underline" href={`mailto:${props.supportEmail}`}>{props.supportEmail}</a>
          ) : null}
          {props.supportEmail ? " for help." : null}
        </p>
        {cancelHref ? (
          <a className="mt-6 inline-block text-sm font-medium underline" href={cancelHref}>Back to {props.returnHost}</a>
        ) : null}
      </div>
    )
  }

  async function pay(e: React.FormEvent) {
    e.preventDefault()
    const option = options.find((o) => o.id === picked)
    if (!option) return
    if (!EMAIL.test(email.trim())) {
      setProblem("Enter a valid email address.")
      return
    }
    // UPI shows its QR straight away, and Razorpay will not start a UPI payment without the buyer's number.
    const mobile = phone.replace(/[\s-]/g, "")
    if (wantsPhone(option) && !PHONE.test(mobile)) {
      setProblem("Enter a valid 10-digit mobile number.")
      return
    }
    const coupon = code.trim().toUpperCase()
    // A ready-made payment link cannot carry a code; the buyer picks a way to pay that can.
    if (coupon && option.checkout === "link") {
      setProblem("This code cannot be used with this way to pay. Choose another one.")
      return
    }
    setProblem(null)
    say("paycraft_checkout_start", option.id)
    if (option.checkout === "link" && option.url) {
      window.location.assign(option.url)
      return
    }
    setBusy(true)
    try {
      // The providers send the buyer back to PayCraft's result page; it offers the way on to the app.
      const done = new URL("/pay/checkout/done", window.location.origin)
      done.searchParams.set("key", props.apiKey)
      done.searchParams.set("sku", props.sku)
      if (props.returnUrl) done.searchParams.set("return_url", props.returnUrl)
      if (props.test) done.searchParams.set("mode", "test")
      const res = await fetch(`${props.edge}/functions/v1/checkout-initiate?apiKey=${encodeURIComponent(props.apiKey)}`, {
        method: "POST",
        headers: { "content-type": "application/json", ...(props.test ? { "x-paycraft-mode": "test" } : {}) },
        body: JSON.stringify({
          sku: props.sku,
          customer: { email: email.trim().toLowerCase(), ...(wantsPhone(option) ? { phone: mobile } : {}) },
          ...(methodFor(option) ? { method: methodFor(option) } : {}),
          currency: props.currency,
          provider: option.id,
          return_url: done.toString(),
          ...(coupon ? { coupon_code: coupon } : {}),
        }),
      })
      const body = (await res.json().catch(() => ({}))) as { url?: string | null; error?: string; message?: string; granted?: boolean }
      // A code for the whole price: nothing to pay, the purchase is already granted.
      if (res.ok && body.granted) {
        done.searchParams.set("paycraft_checkout", "success")
        window.location.assign(body.url ?? done.toString())
        return
      }
      // A refused code comes with the server's own sentence for the buyer.
      if (body.error?.startsWith("coupon_")) {
        setCodeOpen(true)
        setProblem(body.message ?? "This code cannot be used.")
        setBusy(false)
        return
      }
      if (res.ok && body.url) {
        // PayCraft's own pay step opens right here; anything else (Stripe, a provider's page) is a navigation.
        const own = new URL(body.url, window.location.origin)
        if (own.origin === window.location.origin && own.pathname.startsWith("/pay/razorpay/")) {
          const step = await fetch(`${own.pathname}/options`, { cache: "no-store" }).then((r) => (r.ok ? r.json() : null), () => null)
          if (step) {
            setPayStep(step)
            setBusy(false)
            return
          }
        }
        window.location.assign(body.url)
        return
      }
      setProblem(reasonFor(res.status, String(body.error ?? "")))
    } catch {
      setProblem("Check your connection and try again.")
    }
    setBusy(false)
  }

  if (payStep) return <RazorpayPay options={payStep} embedded onClose={() => setPayStep(null)} />

  return (
    <form onSubmit={pay} noValidate>
      <h2 className="text-2xl font-semibold text-ink-900">Choose a payment method</h2>

      <label htmlFor={emailId} className="mt-8 block text-sm font-medium text-ink-800">Email</label>
      <input
        id={emailId}
        type="email"
        inputMode="email"
        autoComplete="email"
        required
        value={email}
        onChange={(e) => {
          setEmail(e.target.value)
          setProblem(null)
        }}
        placeholder="you@example.com"
        className="mt-2 block w-full rounded-lg border border-ink-300 px-4 py-3 text-base text-ink-900 placeholder:text-ink-400 focus:border-ink-900 focus:outline-none focus:ring-2 focus:ring-ink-900/15"
      />
      <p className="mt-2 text-sm text-ink-500">Your receipt is sent to this address.</p>

      <fieldset className="mt-8">
        <legend className="sr-only">Payment method</legend>
        <div className="divide-y divide-ink-200 overflow-hidden rounded-xl border border-ink-200">
          {options.map((o) => {
            const on = o.id === picked
            return (
              <label
                key={o.id}
                className={`flex cursor-pointer gap-4 px-4 py-4 transition-colors sm:px-5 ${on ? "bg-ink-50" : "bg-white hover:bg-ink-50/60"}`}
              >
                <input
                  type="radio"
                  name="payment-option"
                  value={o.id}
                  checked={on}
                  onChange={() => {
                    setPicked(o.id)
                    setProblem(null)
                    say("paycraft_provider_select", o.id)
                  }}
                  className="mt-3 h-4 w-4 shrink-0 accent-ink-900"
                />
                <OptionLogo option={o} />
                <span className="min-w-0 flex-1">
                  <span className="flex flex-wrap items-center gap-x-3 gap-y-1">
                    <span className="font-medium text-ink-900">{o.name}</span>
                    {o.recommended ? (
                      <span className="rounded-full bg-ink-900 px-2 py-0.5 text-xs font-medium text-white">Recommended</span>
                    ) : null}
                  </span>
                  <span className={o.methods.length > 1 ? "mt-2 flex flex-wrap gap-2" : "hidden"}>
                    {o.methods.map((m) => {
                      const Icon = ICON[m.id] ?? CreditCard
                      const mark = METHOD_MARK[m.id]
                      // A Razorpay method is a choice the buyer makes here; elsewhere the chips only inform.
                      if (on && methodsOf(o).some((x) => x.id === m.id)) {
                        const chosen = methodFor(o) === m.id
                        return (
                          <button
                            key={m.id}
                            type="button"
                            aria-pressed={chosen}
                            onClick={() => setMethod(m.id)}
                            className={`inline-flex items-center gap-1.5 rounded-md border px-2.5 py-1.5 text-xs font-medium transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-ink-900 ${chosen ? "border-ink-900 bg-ink-900 text-white" : "border-ink-300 bg-white text-ink-700 hover:border-ink-500"}`}
                          >
                            <Icon className="h-3.5 w-3.5" aria-hidden="true" />
                            {m.label}
                          </button>
                        )
                      }
                      return (
                        <span key={m.id} className="inline-flex items-center gap-1.5 rounded-md border border-ink-200 bg-white px-2 py-1 text-xs text-ink-700">
                          {mark ? <Mark id={mark} label="" className="h-3.5 w-auto" /> : <Icon className="h-3.5 w-3.5" aria-hidden="true" />}
                          {m.label}
                        </span>
                      )
                    })}
                  </span>
                  {o.card_brands.length ? (
                    <span className="mt-3 flex flex-wrap items-center gap-2">
                      {o.card_brands.map((brand) =>
                        MARKS.has(brandMark(brand)) ? (
                          <span key={brand} className="flex h-6 w-10 items-center justify-center rounded border border-ink-200 bg-white px-1">
                            <Mark id={brandMark(brand)} label={brand} className="max-h-3.5 w-auto max-w-full" />
                          </span>
                        ) : (
                          <span key={brand} className="rounded border border-ink-200 bg-white px-1.5 py-0.5 text-xs text-ink-600">{brand}</span>
                        )
                      )}
                      {o.international ? <span className="text-sm text-ink-500">International cards accepted.</span> : null}
                    </span>
                  ) : null}
                  {o.id === "upi" ? (
                    <span className="mt-3 flex items-center gap-3">
                      <Mark id="googlepay" label="Google Pay" className="h-6 w-auto" />
                      <Mark id="phonepe" label="PhonePe" className="h-5 w-5" />
                      <Mark id="paytm" label="Paytm" className="h-6 w-auto" />
                    </span>
                  ) : null}
                  {on && wantsPhone(o) ? (
                    <span className="mt-4 block">
                      <label htmlFor={phoneId} className="block text-sm font-medium text-ink-800">Mobile number</label>
                      <input
                        id={phoneId}
                        type="tel"
                        inputMode="tel"
                        autoComplete="tel"
                        value={phone}
                        onChange={(e) => {
                          setPhone(e.target.value)
                          setProblem(null)
                        }}
                        placeholder="98765 43210"
                        className="mt-2 block w-full rounded-lg border border-ink-300 bg-white px-4 py-3 text-base text-ink-900 placeholder:text-ink-400 focus:border-ink-900 focus:outline-none focus:ring-2 focus:ring-ink-900/15"
                      />
                      <span className="mt-2 block text-sm text-ink-500">
                        {o.id === "upi" ? "Use the number linked to your UPI app." : "Used for payment updates from Razorpay."}
                      </span>
                    </span>
                  ) : null}
                  <span className="mt-2 block text-sm text-ink-500">
                    {o.note ? <span className="block">{o.note}</span> : null}
                    {o.id !== o.via ? <span className="block">Processed by {o.via === "razorpay" ? "Razorpay" : o.via}.</span> : null}
                  </span>
                </span>
              </label>
            )
          })}
        </div>
      </fieldset>

      {codeOpen ? (
        <div className="mt-6">
          <label htmlFor={codeId} className="block text-sm font-medium text-ink-800">Discount code</label>
          <input
            id={codeId}
            type="text"
            autoComplete="off"
            autoCapitalize="characters"
            spellCheck={false}
            value={code}
            onChange={(e) => {
              setCode(e.target.value)
              setApplied(null)
              setProblem(null)
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault()
                void applyCode()
              }
            }}
            className="mt-2 block w-full rounded-lg border border-ink-300 bg-white px-4 py-3 text-base uppercase text-ink-900 focus:border-ink-900 focus:outline-none focus:ring-2 focus:ring-ink-900/15"
          />
          {applied ? (
            <p role="status" className="mt-2 text-sm font-medium text-success-700">
              {applied.percent >= 100
                ? `${applied.code} applied. Nothing to pay${lasts}.`
                : `${applied.code} applied: ${applied.percent}% off. You pay ${discountedPrice}${lasts}.`}
            </p>
          ) : (
            <button
              type="button"
              onClick={() => void applyCode()}
              disabled={checking || !code.trim()}
              className="mt-3 rounded-lg border border-ink-300 px-4 py-2 text-sm font-medium text-ink-800 hover:border-ink-500 disabled:opacity-50"
            >
              {checking ? "Checking…" : "Apply code"}
            </button>
          )}
        </div>
      ) : (
        <button type="button" onClick={() => setCodeOpen(true)} className="mt-6 text-sm font-medium text-ink-700 underline">
          Have a discount code?
        </button>
      )}

      {problem ? (
        <p role="alert" className="mt-5 rounded-lg border border-danger-500/40 bg-danger-50 px-4 py-3 text-sm text-danger-700">{problem}</p>
      ) : null}

      <button
        type="submit"
        disabled={busy}
        className="mt-6 block w-full rounded-lg px-5 py-3.5 text-base font-semibold transition-opacity focus:outline-none focus-visible:ring-2 focus-visible:ring-ink-900 focus-visible:ring-offset-2 disabled:opacity-60"
        style={{ backgroundColor: props.accent, color: props.ink }}
      >
        {busy
          ? "Please wait…"
          : applied && !props.trial
          ? applied.percent >= 100 ? "Get it free" : `Pay ${discountedPrice}`
          : props.payLabel}
      </button>

      <p className="mt-4 text-sm text-ink-500">
        Payments are processed securely.
        {props.termsUrl ? <> By paying you agree to the <a className="underline" href={props.termsUrl}>terms</a></> : null}
        {props.termsUrl && props.privacyUrl ? <> and <a className="underline" href={props.privacyUrl}>privacy policy</a>.</> : props.termsUrl ? "." : null}
      </p>
      {cancelHref ? (
        <a className="mt-6 inline-block text-sm text-ink-600 underline" href={cancelHref}>Cancel and return to {props.returnHost}</a>
      ) : null}
      {props.test ? <p className="mt-6 text-xs text-warning-700">Test mode. No real payment is made.</p> : null}
    </form>
  )
}
