// supabase/functions/attempt-recover/deps.ts
//
// The real production deps for runRecover (paycraft-web-abandon-recovery, T6). Kept OUT of index.ts so it can be
// imported by attempt-stitch (which runs the loop on its own tick) without triggering index.ts's Deno.serve.

import { knob } from "../_shared/rconfig.ts"
import { sendEmail } from "../_shared/email.ts"
import { type RunRecoverDeps } from "./run.ts"
import type { recoveryFacts } from "./recover.ts"

// deno-lint-ignore no-explicit-any
type Any = any

export const DASHBOARD_URL = Deno.env.get("PAYCRAFT_DASHBOARD_URL") || "https://paycraft.mobilebytesensei.com"
const AI_COPY_SECRET = Deno.env.get("RECOVERY_AI_SECRET") || ""

/** Ask the Worker (MBS router) for the copy. Non-200 / unreachable → null, so run.ts uses the fallback. */
async function aiCopy(facts: ReturnType<typeof recoveryFacts>, budgetUsd: number): Promise<unknown | null> {
  if (!AI_COPY_SECRET) return null
  try {
    const res = await fetch(`${DASHBOARD_URL}/api/ai/recovery-copy`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${AI_COPY_SECRET}` },
      body: JSON.stringify({ facts, budgetUsd }),
    })
    if (!res.ok) return null
    const b = await res.json().catch(() => null)
    return b?.copy ?? null
  } catch {
    return null
  }
}

/** The production deps for runRecover. */
export function buildRecoverDeps(db: Any, now: Date): RunRecoverDeps {
  return {
    now,
    optoutBase: `${Deno.env.get("SUPABASE_URL") ?? ""}/functions/v1/recovery-optout`,
    offerHours: Number(knob("recover_offer_hours")),
    aiBudgetUsd: Number(knob("recover_ai_budget_usd")),
    due: async () => {
      const { data, error } = await db.rpc("recovery_due", {
        p_now: now.toISOString(),
        p_lookback_min: knob("recover_lookback_min"),
        p_cap_days: knob("recover_cap_days"),
      })
      if (error) throw new Error(`recovery_due: ${error.message}`)
      return data ?? []
    },
    config: async (tenantId) => {
      const { data } = await db.from("tenant_recovery_config")
        .select("tenant_id,coupon_id,checkout_url,from_name,from_email,sender_verified")
        .eq("tenant_id", tenantId).maybeSingle()
      return data ?? null
    },
    couponPercent: async (couponId) => {
      const { data } = await db.from("tenant_coupons").select("percent_off").eq("id", couponId).maybeSingle()
      return data?.percent_off ?? null
    },
    mintOffer: async (tenantId, userRef, couponId, sku, expiresAtIso) => {
      const { data } = await db.from("winback_offers")
        .insert({ tenant_id: tenantId, user_ref: userRef, coupon_id: couponId, reason_code: "web_recovery", sku, expires_at: expiresAtIso })
        .select("id").single()
      if (data?.id) return data.id as string
      // UNIQUE(tenant,user_ref,coupon): the buyer already has this offer — reuse the live one.
      const { data: existing } = await db.from("winback_offers")
        .select("id").eq("tenant_id", tenantId).eq("user_ref", userRef).eq("coupon_id", couponId)
        .is("redeemed_at", null).gt("expires_at", now.toISOString()).maybeSingle()
      return existing?.id ?? null
    },
    aiCopy,
    sendEmail: (p) => sendEmail(p),
    record: async (r) => {
      const { error } = await db.rpc("recovery_record", {
        p_tenant_id: r.tenantId,
        p_attempt_ref: r.attemptRef,
        p_user_ref: r.userRef,
        p_email: r.email,
        p_mode: r.mode,
        p_offer_id: r.offerId,
        p_ai_source: r.aiSource,
        p_subject: r.subject,
        p_body: r.body,
        p_cta_url: r.ctaUrl,
        p_skip_reason: r.skipReason,
      })
      if (error) throw new Error(`recovery_record: ${error.message}`)
    },
    appName: async (tenantId) => {
      const { data } = await db.from("tenants").select("name").eq("id", tenantId).maybeSingle()
      return data?.name ?? "the app"
    },
  }
}
