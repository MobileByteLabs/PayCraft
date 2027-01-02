import { withApiKey } from "@/lib/api-v1-helpers"
import { forwardSubscriberMutation } from "@/lib/subscriber-mutation"

export const dynamic = "force-dynamic"

/**
 * POST /v1/subscribers/change-plan — `{ email, plan, mode? }` (scope `subscribers:write`, migration 237).
 * Moves the subscriber's live subscription to another plan of this app. Stripe: now, prorated difference invoiced.
 * Razorpay: at the end of the current cycle. → 200 `{ plan, effective, charge_status?, charged? }` — see lib/subscriber-mutation.ts.
 */
export async function POST(req: Request) {
  return withApiKey(req, "subscribers:write", (ctx) => forwardSubscriberMutation(req, ctx, ctx.tenantId, "subscription-change"))
}
