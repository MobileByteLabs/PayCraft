"use client"

import { useState } from "react"
import { payButton, payButtonQuiet } from "../shell"

interface Props {
  apiKey: string
  sku: string
  email: string
  attempt: string | null
  edge: string
  successUrl: string | null
  cancelUrl: string | null
}

type Result = { kind: "paid"; detail: string } | { kind: "declined" } | { kind: "problem"; detail: string }

export function SandboxPay(props: Props) {
  const [busy, setBusy] = useState<"paid" | "failed" | null>(null)
  const [result, setResult] = useState<Result | null>(null)

  async function send(outcome: "paid" | "failed") {
    setBusy(outcome)
    setResult(null)
    try {
      const res = await fetch(`${props.edge}/functions/v1/sandbox-event?apiKey=${encodeURIComponent(props.apiKey)}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          action: "purchase", outcome, sku: props.sku, email: props.email,
          ...(props.attempt ? { attempt_id: props.attempt } : {}),
        }),
      })
      const body = (await res.json().catch(() => ({}))) as { status?: string; error?: string; trial_end?: string | null; quantity?: number }
      if (!res.ok) setResult({ kind: "problem", detail: body.error ?? `The sandbox answered ${res.status}.` })
      else if (outcome === "failed") setResult({ kind: "declined" })
      else if (props.successUrl) {
        window.location.assign(props.successUrl)
        return
      } else {
        setResult({
          kind: "paid",
          detail: body.status === "trialing" ? "The free trial has started." : body.quantity ? `${body.quantity} units were added.` : "The purchase is active.",
        })
      }
    } catch {
      setResult({ kind: "problem", detail: "Check your connection and try again." })
    }
    setBusy(null)
  }

  // A decline ends this checkout, as the app will see it: the buyer starts a new one from the app.
  if (result?.kind === "declined") {
    return (
      <div>
        <h1 className="text-2xl font-semibold text-ink-900">Payment declined</h1>
        <p className="mt-2 text-ink-600">The decline is recorded. Return to the app and start the checkout again.</p>
        {props.cancelUrl ? <a className={`${payButtonQuiet} mt-6`} href={props.cancelUrl}>Return</a> : null}
      </div>
    )
  }

  if (result?.kind === "paid") {
    return (
      <div>
        <h1 className="text-2xl font-semibold text-ink-900">Test payment recorded</h1>
        <p className="mt-2 text-ink-600">{result.detail} Return to the app to see it.</p>
      </div>
    )
  }

  return (
    <div>
      <h1 className="text-2xl font-semibold text-ink-900">Choose what this payment does</h1>
      <p className="mt-2 text-ink-600">
        Test mode for <span className="font-medium text-ink-900">{props.sku}</span>, bought as{" "}
        <span className="font-medium text-ink-900">{props.email}</span>. No money moves.
      </p>
      {result?.kind === "problem" ? (
        <p role="alert" className="mt-4 rounded-lg bg-danger-50 px-4 py-3 text-sm text-danger-700">{result.detail}</p>
      ) : null}
      <div className="mt-6 space-y-3">
        <button type="button" className={payButton} disabled={busy !== null} onClick={() => send("paid")}>
          {busy === "paid" ? "Recording…" : "Pay successfully"}
        </button>
        <button type="button" className={payButtonQuiet} disabled={busy !== null} onClick={() => send("failed")}>
          {busy === "failed" ? "Recording…" : "Decline the payment"}
        </button>
        {props.cancelUrl ? (
          <a className={payButtonQuiet} href={props.cancelUrl}>Cancel and return</a>
        ) : null}
      </div>
    </div>
  )
}
