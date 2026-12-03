// supabase/functions/_shared/billing-issues.ts
//
// A failed renewal / trial-conversion charge, handled end to end (migration 233):
//
//   payment failed  → one OPEN billing_issues row per subscription (bumped on each further failure); the user is
//                     emailed ONCE ("Payment failed. Update your card to keep <plan>.", with the hosted invoice
//                     link); the owner gets a `billing_issue` alert (24 h dedupe per subscription); and when the
//                     rconfig knob billing_dunning_window_days is 0 the subscription is cancelled at the provider
//                     right away. Access is already gone: `past_due` → on_billing_retry is not entitled.
//   retry paid      → the issue is resolved `recovered`. The app shows Pro again on its next sync.
//   deadline passed → billing-dunning (hourly) cancels at the provider, resolves `cancelled`, emails ONCE
//                     ("Your <plan> subscription ended because payment failed. You're on the Free plan.").
//   provider ended  → (Stripe's own dunning cancelled it first) resolved `provider_ended`, same ended email.
//
// The SDK reads the open issue through get_billing_issue when the device is not premium, so the app can say why.
//
// Storage is behind IssueStore so the flow is unit-tested with an in-memory store; supabaseIssueStore is the
// production adapter. Nothing here throws into a webhook: every effect is best-effort and logged.

import { type EmailParams, paymentFailedEmail, type SendResult, subscriptionEndedEmail } from "./email.ts"
import { knob } from "./rconfig.ts"

// deno-lint-ignore no-explicit-any
type Any = any

export type IssueOutcome = "recovered" | "cancelled" | "provider_ended"

export interface BillingIssue {
  id: string
  tenant_id: string
  provider: string
  provider_subscription_id: string
  email: string | null
  plan: string | null
  mode: "live" | "test"
  hosted_invoice_url: string | null
  failure_count: number
  first_failed_at: string
  last_failed_at: string
  resolve_by: string
  user_notified_at: string | null
  ended_notified_at: string | null
  resolved_at: string | null
  outcome: IssueOutcome | null
}

export interface PaymentFailure {
  tenantId: string
  provider: string
  subscriptionId: string
  email: string | null
  plan: string | null
  mode: "live" | "test"
  hostedInvoiceUrl: string | null
}

export interface IssueStore {
  findOpen(provider: string, subscriptionId: string): Promise<BillingIssue | null>
  insert(row: Omit<BillingIssue, "id">): Promise<BillingIssue>
  update(id: string, patch: Partial<BillingIssue>): Promise<void>
  /** Open issues whose deadline has passed. */
  due(now: Date): Promise<BillingIssue[]>
  appName(tenantId: string): Promise<string>
}

export interface IssueDeps {
  now?: () => Date
  sendEmail?: (p: EmailParams) => Promise<SendResult>
  /** Owner alert sink (deliverAlert bound to the db); absent = no owner alert. */
  alertOwner?: (a: { tenantId: string; dedupeKey: string; title: string; body: string; payload: Record<string, unknown> }) => Promise<unknown>
  /** Cancel the subscription at the provider NOW. true = cancelled (or already gone). */
  cancelAtProvider?: (issue: BillingIssue) => Promise<boolean>
}

/** The dunning deadline for a failure seen at `now`: the rconfig knob, in whole days; 0 = right now. */
export function dunningDeadline(now: Date, days = knob("billing_dunning_window_days")): Date {
  return new Date(now.getTime() + Math.max(0, days) * 24 * 3600 * 1000)
}

/**
 * A charge failed. Opens the issue (or bumps the open one), tells the user once, alerts the owner, and when the
 * window is 0 cancels at the provider at once. Returns the issue as stored after all effects.
 */
export async function onPaymentFailed(store: IssueStore, f: PaymentFailure, deps: IssueDeps = {}): Promise<BillingIssue> {
  const now = (deps.now ?? (() => new Date()))()
  const nowIso = now.toISOString()
  const email = f.email?.toLowerCase() ?? null
  let issue = await store.findOpen(f.provider, f.subscriptionId)
  if (issue) {
    const patch: Partial<BillingIssue> = {
      failure_count: issue.failure_count + 1,
      last_failed_at: nowIso,
      hosted_invoice_url: f.hostedInvoiceUrl ?? issue.hosted_invoice_url,
      email: issue.email ?? email,
      plan: issue.plan ?? f.plan,
    }
    await store.update(issue.id, patch)
    issue = { ...issue, ...patch }
  } else {
    issue = await store.insert({
      tenant_id: f.tenantId, provider: f.provider, provider_subscription_id: f.subscriptionId,
      email, plan: f.plan, mode: f.mode, hosted_invoice_url: f.hostedInvoiceUrl,
      failure_count: 1, first_failed_at: nowIso, last_failed_at: nowIso,
      resolve_by: dunningDeadline(now).toISOString(),
      user_notified_at: null, ended_notified_at: null, resolved_at: null, outcome: null,
    })
  }
  const appName = await store.appName(f.tenantId)

  // Tell the user once per issue, never per retry.
  if (!issue.user_notified_at && issue.email && deps.sendEmail) {
    const windowDays = Math.max(0, Math.round((new Date(issue.resolve_by).getTime() - now.getTime()) / 86_400_000))
    const r = await deps.sendEmail({ ...paymentFailedEmail(appName, issue.plan, issue.hosted_invoice_url, windowDays), to: issue.email })
    if (r.ok) {
      await store.update(issue.id, { user_notified_at: nowIso })
      issue = { ...issue, user_notified_at: nowIso }
    } else console.warn(`[billing-issues] payment-failed email not sent (${issue.provider_subscription_id}): ${r.error}`)
  }

  // The owner: one alert per subscription per 24 h (deliverAlert's dedupe).
  if (deps.alertOwner) {
    await deps.alertOwner({
      tenantId: f.tenantId, dedupeKey: `billing:${f.provider}:${f.subscriptionId}`,
      title: `Payment failed — ${issue.plan ?? "subscription"} (${f.provider})`,
      body: `A renewal charge failed for ${issue.email ?? "a subscriber"} (${f.provider} ${f.subscriptionId}). Access is paused. ` +
        (new Date(issue.resolve_by) <= now
          ? "The subscription is being cancelled now (dunning window 0)."
          : `The provider keeps retrying until ${new Date(issue.resolve_by).toISOString().slice(0, 16).replace("T", " ")} UTC; then PayCraft cancels it.`),
      payload: { provider: f.provider, subscription_id: f.subscriptionId, plan: issue.plan, failure_count: issue.failure_count, resolve_by: issue.resolve_by },
    }).catch((e) => console.warn(`[billing-issues] owner alert failed: ${(e as Error).message}`))
  }

  // Window 0: end it now rather than on the hourly job.
  if (new Date(issue.resolve_by) <= now) issue = await endIssue(store, issue, "cancelled", deps, now)
  return issue
}

/** A later charge paid: the issue is over, the app shows Pro again on its next sync. */
export async function onPaymentRecovered(store: IssueStore, provider: string, subscriptionId: string, deps: IssueDeps = {}): Promise<BillingIssue | null> {
  const issue = await store.findOpen(provider, subscriptionId)
  if (!issue) return null
  const nowIso = (deps.now ?? (() => new Date()))().toISOString()
  await store.update(issue.id, { resolved_at: nowIso, outcome: "recovered" })
  return { ...issue, resolved_at: nowIso, outcome: "recovered" }
}

/** The provider ended the subscription (its own dunning gave up, or our cancel landed). */
export async function onSubscriptionEnded(store: IssueStore, provider: string, subscriptionId: string, deps: IssueDeps = {}): Promise<BillingIssue | null> {
  const issue = await store.findOpen(provider, subscriptionId)
  if (!issue) return null
  return endIssue(store, issue, "provider_ended", deps, (deps.now ?? (() => new Date()))())
}

/** The hourly job: every open issue past its deadline is cancelled at the provider and closed. */
export async function runDunning(store: IssueStore, deps: IssueDeps = {}): Promise<{ due: number; cancelled: number; failed: string[] }> {
  const now = (deps.now ?? (() => new Date()))()
  const due = await store.due(now)
  const out = { due: due.length, cancelled: 0, failed: [] as string[] }
  for (const issue of due) {
    try {
      const ok = deps.cancelAtProvider ? await deps.cancelAtProvider(issue) : false
      if (!ok) { out.failed.push(issue.provider_subscription_id); continue }
      await endIssue(store, issue, "cancelled", { ...deps, cancelAtProvider: undefined }, now) // cancelled above
      out.cancelled++
    } catch (e) {
      console.error(`[billing-dunning] ${issue.provider_subscription_id}: ${(e as Error).message}`)
      out.failed.push(issue.provider_subscription_id)
    }
  }
  return out
}

async function endIssue(store: IssueStore, issue: BillingIssue, outcome: "cancelled" | "provider_ended", deps: IssueDeps, now: Date): Promise<BillingIssue> {
  const nowIso = now.toISOString()
  if (outcome === "cancelled" && !issue.resolved_at && deps.cancelAtProvider) {
    // Called from onPaymentFailed with window 0; runDunning cancels before it gets here.
    const ok = await deps.cancelAtProvider(issue)
    if (!ok) { console.warn(`[billing-issues] cancel at provider failed (${issue.provider_subscription_id}); the hourly job retries`); return issue }
  }
  const patch: Partial<BillingIssue> = { resolved_at: nowIso, outcome }
  if (!issue.ended_notified_at && issue.email && deps.sendEmail) {
    const r = await deps.sendEmail({ ...subscriptionEndedEmail(await store.appName(issue.tenant_id), issue.plan), to: issue.email })
    if (r.ok) patch.ended_notified_at = nowIso
    else console.warn(`[billing-issues] ended email not sent (${issue.provider_subscription_id}): ${r.error}`)
  }
  await store.update(issue.id, patch)
  return { ...issue, ...patch }
}

/** Stripe: cancel immediately (not at period end — the period was never paid for). 404 counts as gone. */
export async function cancelStripeSubscription(secretKey: string, subscriptionId: string, fetchFn: typeof fetch = fetch): Promise<boolean> {
  const res = await fetchFn(`https://api.stripe.com/v1/subscriptions/${encodeURIComponent(subscriptionId)}`, {
    method: "DELETE",
    headers: { Authorization: `Bearer ${secretKey}`, "Idempotency-Key": `dunning-cancel:${subscriptionId}` },
  })
  if (res.ok || res.status === 404) return true
  console.error(`[billing-issues] stripe cancel ${subscriptionId} → ${res.status} ${(await res.text()).slice(0, 200)}`)
  return false
}

/** The production store over the service-role client. */
export function supabaseIssueStore(db: Any): IssueStore {
  const names = new Map<string, string>()
  return {
    async findOpen(provider, subscriptionId) {
      const { data, error } = await db.from("billing_issues").select("*")
        .eq("provider", provider).eq("provider_subscription_id", subscriptionId).is("resolved_at", null).maybeSingle()
      if (error) throw new Error(`billing_issues read: ${error.message}`)
      return (data as BillingIssue | null) ?? null
    },
    async insert(row) {
      const { data, error } = await db.from("billing_issues").insert(row).select("*").single()
      if (error) throw new Error(`billing_issues insert: ${error.message}`)
      return data as BillingIssue
    },
    async update(id, patch) {
      const { error } = await db.from("billing_issues").update({ ...patch, updated_at: new Date().toISOString() }).eq("id", id)
      if (error) throw new Error(`billing_issues update: ${error.message}`)
    },
    async due(now) {
      const { data, error } = await db.from("billing_issues").select("*").is("resolved_at", null).lte("resolve_by", now.toISOString()).limit(200)
      if (error) throw new Error(`billing_issues due: ${error.message}`)
      return (data ?? []) as BillingIssue[]
    },
    async appName(tenantId) {
      const hit = names.get(tenantId)
      if (hit) return hit
      const { data } = await db.from("tenants").select("name").eq("id", tenantId).maybeSingle()
      const name = (data?.name as string | undefined) || "your app"
      names.set(tenantId, name)
      return name
    },
  }
}
