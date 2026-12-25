// supabase/functions/attempt-recover/run.ts
//
// Web abandon recovery — the orchestration (paycraft-web-abandon-recovery, T6). Dependency-injected so the
// per-row decisioning is unit-tested without a live DB / router / mailer. index.ts wires the real deps; the
// attempt-stitch tick pings the dashboard which... no — the edge owns this loop (service role + Resend raw HTML
// + the winback_offers write), and only the AI *copy* comes from the Worker (aiCopy → /api/ai/recovery-copy),
// with a deterministic fallback so a missing model never means a skipped buyer.

import {
  copyFromModel,
  type DueRow,
  fallbackCopy,
  recoverable,
  recoveryFacts,
} from "./recover.ts"
import { buyerRef } from "../_shared/winback-offer.ts"
import { abandonRecoveryEmail } from "../_shared/email.ts"

export interface RecoveryConfig {
  tenant_id: string
  coupon_id: string | null
  checkout_url: string | null
  from_name: string | null
  from_email: string | null
  sender_verified: boolean
}

export interface RunRecoverDeps {
  /** Candidate web abandons (recovery_due RPC). */
  due: () => Promise<DueRow[]>
  /** Per-tenant recovery config (enabled rows only come back from due, but we still need coupon/checkout/sender). */
  config: (tenantId: string) => Promise<RecoveryConfig | null>
  /** The recovery coupon's percent_off (for the offer line + the model facts). */
  couponPercent: (couponId: string) => Promise<number | null>
  /** Mint (or reuse) the buyer's win-back offer; the offer id, or null if it couldn't be created. */
  mintOffer: (tenantId: string, userRef: string, couponId: string, sku: string | null, expiresAtIso: string) => Promise<string | null>
  /** Ask the Worker (MBS router) for the copy; null → the caller uses the fallback. Never throws. */
  aiCopy: (facts: ReturnType<typeof recoveryFacts>, budgetUsd: number) => Promise<unknown | null>
  /** Send the email. */
  sendEmail: (p: { to: string; subject: string; html: string; from?: string }) => Promise<{ ok: boolean; error?: string }>
  /** Record the recovery (recovery_record RPC): messaged on success, suppressed(skip) otherwise. Idempotent. */
  record: (r: {
    tenantId: string
    attemptRef: string
    userRef: string
    email: string
    mode: string
    offerId: string | null
    aiSource: "model" | "fallback" | null
    subject: string | null
    body: string | null
    ctaUrl: string | null
    skipReason: string | null
  }) => Promise<void>
  appName: (tenantId: string) => Promise<string>
  /** Base URL of the opt-out endpoint; the email's unsubscribe link is `${optoutBase}?t=…&e=…`. */
  optoutBase: string
  offerHours: number
  aiBudgetUsd: number
  now: Date
}

export interface RunRecoverResult {
  considered: number
  messaged: number
  skipped: number
  errors: string[]
}

export async function runRecover(deps: RunRecoverDeps): Promise<RunRecoverResult> {
  const out: RunRecoverResult = { considered: 0, messaged: 0, skipped: 0, errors: [] }
  const rows = await deps.due()
  for (const row of rows) {
    out.considered++
    try {
      if (!recoverable(row)) {
        out.skipped++
        continue
      }
      const cfg = await deps.config(row.tenant_id)
      if (!cfg?.coupon_id || !cfg.checkout_url) {
        out.skipped++
        continue
      }
      const userRef = await buyerRef(row.tenant_id, row.email, null)
      if (!userRef) {
        out.skipped++
        continue
      }
      const percentOff = await deps.couponPercent(cfg.coupon_id)
      const expiresAt = new Date(deps.now.getTime() + deps.offerHours * 3600_000).toISOString()
      const offerId = await deps.mintOffer(row.tenant_id, userRef, cfg.coupon_id, row.plan, expiresAt)

      const facts = recoveryFacts(row, offerId ? percentOff : null)
      const appName = await deps.appName(row.tenant_id)
      const fallback = fallbackCopy(appName, facts)
      let copy = fallback
      try {
        const raw = await deps.aiCopy(facts, deps.aiBudgetUsd)
        if (raw != null) copy = copyFromModel(raw, fallback)
      } catch (e) {
        out.errors.push(`ai ${row.attempt_ref}: ${(e as Error).message}`)
      }

      const sku = row.plan ?? ""
      const ctaUrl = `${cfg.checkout_url}${cfg.checkout_url.includes("?") ? "&" : "?"}` +
        `plan=${encodeURIComponent(sku)}${offerId ? `&pc_offer=${encodeURIComponent(offerId)}` : ""}`
      const unsubUrl = `${deps.optoutBase}?t=${row.tenant_id}&e=${encodeURIComponent(row.email)}`
      const from = cfg.sender_verified && cfg.from_email
        ? `${cfg.from_name ? `${cfg.from_name} ` : ""}<${cfg.from_email}>`.trim()
        : undefined

      const sent = await deps.sendEmail(
        abandonRecoveryEmail(row.email, copy.subject, copy.body, ctaUrl, copy.ctaLabel, unsubUrl, from),
      )
      await deps.record({
        tenantId: row.tenant_id,
        attemptRef: row.attempt_ref,
        userRef,
        email: row.email,
        mode: row.mode,
        offerId,
        aiSource: sent.ok ? copy.source : null,
        subject: sent.ok ? copy.subject : null,
        body: sent.ok ? copy.body : null,
        ctaUrl: sent.ok ? ctaUrl : null,
        skipReason: sent.ok ? null : `email_failed:${sent.error ?? "unknown"}`.slice(0, 80),
      })
      sent.ok ? out.messaged++ : out.skipped++
    } catch (e) {
      out.errors.push(`${row.attempt_ref}: ${(e as Error).message}`)
    }
  }
  return out
}
