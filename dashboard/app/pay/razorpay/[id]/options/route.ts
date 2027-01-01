import { NextResponse } from "next/server"
import { checkoutOptionsFor, loadRazorpayReturn } from "@/lib/razorpay-pay"
export const dynamic = "force-dynamic"

/**
 * GET /pay/razorpay/{id}/options — what the pay step needs, as JSON, so the hosted checkout can open the
 * payment on its OWN page instead of navigating to /pay/razorpay/{id}. Exactly what that page renders from
 * (the id is the capability, as it is there); unknown or expired ids are a 404.
 */
export async function GET(_req: Request, ctx: { params: Promise<{ id: string }> }) {
  const row = await loadRazorpayReturn((await ctx.params).id)
  if (!row) return NextResponse.json({ error: "not_found" }, { status: 404 })
  return NextResponse.json(checkoutOptionsFor(row), { headers: { "cache-control": "no-store" } })
}
