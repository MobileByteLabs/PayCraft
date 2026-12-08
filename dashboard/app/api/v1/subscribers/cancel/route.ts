import { withApiKey } from "@/lib/api-v1-helpers"
import { forwardSubscriberMutation } from "@/lib/subscriber-mutation"

export const dynamic = "force-dynamic"

/**
 * POST /v1/subscribers/cancel — `{ email, mode? }` (scope `subscribers:write`, migration 237).
 * Cancels the subscriber's live subscription at the end of the paid period (Stripe cancel_at_period_end,
 * Razorpay cancel_at_cycle_end). → 200 `{ cancelled: true, ends_at }` — see lib/subscriber-mutation.ts.
 */
export async function POST(req: Request) {
  return withApiKey(req, "subscribers:write", (ctx) => forwardSubscriberMutation(req, ctx, ctx.tenantId, "subscription-cancel"))
}
