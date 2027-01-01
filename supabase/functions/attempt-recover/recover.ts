// supabase/functions/attempt-recover/recover.ts
//
// Web abandon recovery — the PURE half (paycraft-web-abandon-recovery). No I/O: the orchestrator (index.ts)
// loads rows via recovery_due, calls these to decide + build the AI facts + the fallback copy, then mints the
// offer, asks the Worker for the AI copy and sends the email. Kept here so the rules are unit-tested in one place.
//
// PII boundary (GOAL D6): recoveryFacts carries NO email / free text / credential — only plan, price, how far
// the buyer got and why they stopped. The email address rides separately, straight to the mailer.

import { failureReason } from "../_shared/failure-reason.ts"

/** One row from the recovery_due RPC (migration 246). */
export interface DueRow {
  attempt_ref: string
  tenant_id: string
  mode: string
  email: string
  plan: string | null
  provider: string
  outcome: string
  error_class: string | null
  error_code: string | null
  occurred_at: string
  product_name: string | null
  amount_cents: number | null
  currency: string | null
  plan_interval: string | null
  trial_days: number | null
}

/** Sanitized facts handed to the model — never the buyer's email or any free text. */
export interface RecoveryFacts {
  plan: string
  priceText: string
  interval: string | null
  trialDays: number | null
  furthest: "left before paying" | "reached the payment provider"
  reason: string
  hasOffer: boolean
  percentOff: number | null
}

/** The copy the email needs — from the model, or the deterministic fallback. */
export interface RecoveryCopy {
  subject: string
  body: string
  ctaLabel: string
  source: "model" | "fallback"
}

/**
 * Worth a nudge? The SQL already scoped this to the WEB lane + abandoned/payment_failed. Here we only drop the
 * failures that are the app's own fault (setup/server) — a buyer backing out or a decline is recoverable; a
 * misconfigured plan is not the buyer's to fix (GOAL D4). An abandon carries no error → always recoverable.
 */
export function recoverable(row: DueRow): boolean {
  if (row.outcome !== "payment_failed") return true
  const cause = failureReason(row.error_class, row.error_code).cause
  return cause !== "setup" && cause !== "server"
}

/** "$9.90" / "₹299" — the catalogue price in its own currency; empty when the product price is unknown. */
export function priceText(amountCents: number | null, currency: string | null): string {
  if (amountCents == null || !currency) return ""
  const digits = amountCents % 100 === 0 ? 0 : 2
  try {
    return new Intl.NumberFormat(undefined, { style: "currency", currency, minimumFractionDigits: digits, maximumFractionDigits: digits })
      .format(amountCents / 100)
  } catch {
    return `${amountCents / 100} ${currency}`
  }
}

/** Build the model's facts (no PII). [percentOff] is the recovery coupon's discount, when an offer was minted. */
export function recoveryFacts(row: DueRow, percentOff: number | null): RecoveryFacts {
  const reason = row.outcome === "payment_failed"
    ? failureReason(row.error_class, row.error_code).text
    : "they left the checkout page without paying"
  return {
    plan: row.product_name ?? row.plan ?? "the plan",
    priceText: priceText(row.amount_cents, row.currency),
    interval: row.plan_interval,
    trialDays: row.trial_days,
    furthest: row.outcome === "payment_failed" ? "reached the payment provider" : "left before paying",
    reason,
    hasOffer: percentOff != null,
    percentOff,
  }
}

/**
 * The deterministic fallback copy — used when the AI router is over budget, refuses, or is unreachable, so a
 * missing model NEVER means a skipped buyer (GOAL D7). Honest and plain: the plan, the price, the offer if any,
 * one line of reassurance. No fabricated urgency.
 */
export function fallbackCopy(appName: string, facts: RecoveryFacts): RecoveryCopy {
  const priced = facts.priceText ? ` (${facts.priceText}${facts.interval ? `/${facts.interval}` : ""})` : ""
  const offer = facts.hasOffer && facts.percentOff != null
    ? ` We've set aside ${facts.percentOff}% off to make it easier.`
    : ""
  return {
    subject: `Finish setting up ${facts.plan} on ${appName}`,
    body:
      `Hi — it looks like you started upgrading to ${facts.plan}${priced} on ${appName} but didn't finish.` +
      `${offer} Your spot is saved; you can pick up right where you left off.`,
    ctaLabel: "Complete my upgrade",
    source: "fallback",
  }
}

/** Shape-check + sanitise the model's JSON before it becomes an email. Falls back on anything off. */
export function copyFromModel(raw: unknown, fallback: RecoveryCopy): RecoveryCopy {
  const o = raw as Record<string, unknown> | null
  const subject = typeof o?.subject === "string" ? o.subject.trim() : ""
  const body = typeof o?.body === "string" ? o.body.trim() : ""
  const ctaLabel = typeof o?.cta_label === "string" ? o.cta_label.trim() : ""
  if (!subject || !body || !ctaLabel || subject.length > 160 || body.length > 900) return fallback
  return { subject, body, ctaLabel, source: "model" }
}
