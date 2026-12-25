"use client"

import { useEffect } from "react"
import { checkoutEventBody, type CheckoutEventName } from "@/lib/hosted-checkout"

const REF_KEY = "paycraft_checkout_ref"

function deviceRef(): string {
  try {
    const kept = localStorage.getItem(REF_KEY)
    if (kept) return kept
    const made = crypto.randomUUID()
    localStorage.setItem(REF_KEY, made)
    return made
  } catch {
    return "no-storage" // private mode: still counted, just not told apart
  }
}

/** Records one step of the hosted checkout. Never throws and never blocks: a lost event must not cost a sale. */
export function track(
  edge: string,
  apiKey: string,
  test: boolean,
  name: CheckoutEventName,
  fields: { sku: string; currency?: string | null; provider?: string | null; reason?: string | null },
): void {
  try {
    void fetch(`${edge}/functions/v1/events`, {
      method: "POST",
      keepalive: true, // survives the navigation to the provider's page
      headers: { "content-type": "application/json" },
      body: JSON.stringify(checkoutEventBody({ apiKey, deviceRef: deviceRef(), test, name, at: Date.now(), ...fields })),
    }).catch(() => {})
  } catch {
    // no fetch, no event
  }
}

/** Fires one event when the page shows (the result page has nothing else on the client). */
export function TrackOnce(props: { edge: string; apiKey: string; test: boolean; name: CheckoutEventName; sku: string; reason?: string }) {
  const { edge, apiKey, test, name, sku, reason } = props
  useEffect(() => {
    track(edge, apiKey, test, name, { sku, reason })
  }, [edge, apiKey, test, name, sku, reason])
  return null
}
