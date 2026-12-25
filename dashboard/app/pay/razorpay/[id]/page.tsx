export const dynamic = "force-dynamic"

import type { Metadata } from "next"
import { checkoutOptionsFor, loadRazorpayReturn } from "@/lib/razorpay-pay"
import { RazorpayPay } from "./razorpay-pay"
import { PayShell } from "../../shell"

export const metadata: Metadata = {
  title: "Checkout",
  robots: { index: false, follow: false },
}

/**
 * Public on purpose (outside the signed-in dashboard group): the BUYER lands here from a site's checkout.
 * See lib/razorpay-pay.ts for why it exists. Unknown or expired ids get a dead end, never a redirect.
 */
export default async function RazorpayPayPage(props: { params: Promise<{ id: string }> }) {
  const params = await props.params;
  const row = await loadRazorpayReturn(params.id)
  if (!row) {
    return (
      <PayShell>
        <h1 className="text-2xl font-semibold text-ink-900">This link has expired</h1>
        <p className="mt-2 text-ink-600">Return to the app and start the checkout again.</p>
      </PayShell>
    )
  }
  return <RazorpayPay options={checkoutOptionsFor(row)} />
}
