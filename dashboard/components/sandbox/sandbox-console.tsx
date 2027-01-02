"use client"

import { useState } from "react"
import { useQuery, useQueryClient } from "@tanstack/react-query"
import { TestTube2, Loader2 } from "lucide-react"
import { useDashboard } from "@/components/app-providers"

interface Product {
  sku: string
  display_name: string
  type: string
}
interface SandboxSub {
  id: string
  email: string
  plan: string
  status: string
  current_period_end: string | null
  cancel_at_period_end: boolean | null
}
type Answer = Record<string, unknown>

const LIFECYCLE: { action: string; label: string; when: (s: SandboxSub) => boolean }[] = [
  { action: "trial_end", label: "End trial", when: (s) => s.status === "trialing" },
  { action: "renew", label: "Renew", when: (s) => s.status !== "canceled" },
  { action: "payment_failed", label: "Fail payment", when: (s) => s.status === "active" || s.status === "trialing" },
  { action: "cancel", label: "Cancel at period end", when: (s) => s.status !== "canceled" && !s.cancel_at_period_end },
  { action: "expire", label: "End now", when: (s) => s.status !== "canceled" },
]

const CLOCK: { days: number; label: string }[] = [
  { days: 1, label: "1 day" },
  { days: 7, label: "1 week" },
  { days: 31, label: "1 month" },
]

const STATUS: Record<string, string> = {
  active: "Active", trialing: "In trial", past_due: "Payment failed", canceled: "Ended", unpaid: "Ended",
}

const input = "w-full px-4 py-2.5 bg-ink-50/50 border border-ink-200 rounded-lg text-sm focus:outline-none focus:border-brand-500"
const primary = "px-4 py-2 text-sm font-semibold bg-brand-600 text-white rounded-lg hover:bg-brand-700 disabled:opacity-50 disabled:cursor-not-allowed"
const quiet = "px-3 py-1.5 text-xs font-semibold text-ink-700 border border-ink-200 rounded-lg hover:bg-ink-50 disabled:opacity-50 disabled:cursor-not-allowed"
const label = "text-[11px] font-bold uppercase tracking-wider text-ink-500 block"

export function SandboxConsole() {
  const { tenantId, supabase } = useDashboard()
  const qc = useQueryClient()
  const [email, setEmail] = useState("")
  const [sku, setSku] = useState("")
  const [busy, setBusy] = useState<string | null>(null)
  const [last, setLast] = useState<{ what: string; ok: boolean; answer: Answer } | null>(null)
  // The last paid purchase, kept while refunds and disputes are fired at it.
  const [purchase, setPurchase] = useState<{ id: string; email: string } | null>(null)

  const products = useQuery({
    queryKey: ["sandbox-products", tenantId],
    queryFn: async () => {
      const { data, error } = await supabase.from("tenant_products").select("sku, display_name, type")
        .eq("tenant_id", tenantId).eq("active", true).order("display_order")
      if (error) throw new Error(error.message)
      return (data ?? []) as Product[]
    },
  })
  const subs = useQuery({
    queryKey: ["sandbox-subscribers", tenantId],
    queryFn: async () => {
      const { data, error } = await supabase.from("subscriptions")
        .select("id, email, plan, status, current_period_end, cancel_at_period_end")
        .eq("tenant_id", tenantId).eq("mode", "test").eq("provider", "sandbox")
        .order("updated_at", { ascending: false }).limit(100)
      if (error) throw new Error(error.message)
      return (data ?? []) as SandboxSub[]
    },
  })

  async function fire(what: string, body: Record<string, unknown>) {
    setBusy(what)
    try {
      const res = await fetch("/api/sandbox/events", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) })
      const answer = (await res.json().catch(() => ({}))) as Answer
      setLast({ what, ok: res.ok, answer })
      if (res.ok && typeof answer.purchase_id === "string") setPurchase({ id: answer.purchase_id, email: String(body.email) })
      if (res.ok) qc.invalidateQueries({ queryKey: ["sandbox-subscribers", tenantId] })
    } catch {
      setLast({ what, ok: false, answer: { error: "The request did not reach PayCraft. Check your connection." } })
    }
    setBusy(null)
  }

  const list = products.data ?? []
  const chosen = sku || list[0]?.sku || ""
  const buyer = email.trim().toLowerCase()
  const canBuy = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(buyer) && !!chosen && busy === null
  const nameOf = (s: string) => list.find((p) => p.sku === s)?.display_name ?? s

  return (
    <div>
      <div className="mb-8 pt-6 lg:pt-10">
        <h2 className="text-2xl font-bold text-ink-900 tracking-tight flex items-center gap-3">
          <TestTube2 className="w-6 h-6 text-brand-600" />
          Sandbox
        </h2>
        <p className="text-sm text-ink-500 mt-1 max-w-2xl">
          Test your app's purchase flow without a payment provider. Start a test purchase, then make a renewal, a failed
          payment or a cancellation happen now. Everything here is test mode: no money moves and live subscribers are
          never touched. It checks your integration with PayCraft, not a provider's own behaviour.
        </p>
      </div>

      <section className="rounded-xl border border-ink-200 bg-white p-6">
        <h3 className="text-base font-semibold text-ink-900">Start a test purchase</h3>
        <div className="mt-4 grid gap-4 sm:grid-cols-2">
          <div className="space-y-2">
            <label htmlFor="sbx-email" className={label}>Buyer email</label>
            <input id="sbx-email" type="email" value={email} onChange={(e) => setEmail(e.target.value)} placeholder="tester@example.com" className={input} />
          </div>
          <div className="space-y-2">
            <label htmlFor="sbx-sku" className={label}>Product</label>
            <select id="sbx-sku" value={chosen} onChange={(e) => setSku(e.target.value)} className={input}>
              {list.length === 0 ? <option value="">No active products</option> : null}
              {list.map((p) => <option key={p.sku} value={p.sku}>{p.display_name} ({p.sku})</option>)}
            </select>
          </div>
        </div>
        <div className="mt-4 flex flex-wrap gap-3">
          <button className={primary} disabled={!canBuy} onClick={() => fire("Test purchase", { action: "purchase", outcome: "paid", sku: chosen, email: buyer })}>
            Pay successfully
          </button>
          <button className={quiet} disabled={!canBuy} onClick={() => fire("Declined purchase", { action: "purchase", outcome: "failed", sku: chosen, email: buyer })}>
            Decline the payment
          </button>
          {busy ? <Loader2 className="w-4 h-4 animate-spin self-center text-ink-400" aria-label="Working" /> : null}
        </div>
        <p className="mt-3 text-xs text-ink-500">
          To test from your app instead, open its checkout in test mode and choose Test payment.
        </p>
      </section>

      {last ? (
        <section className={`mt-6 rounded-xl border p-6 ${last.ok ? "border-ink-200 bg-white" : "border-danger-200 bg-danger-50"}`} role="status">
          <h3 className="text-base font-semibold text-ink-900">{last.what}: {last.ok ? "recorded" : "refused"}</h3>
          <pre className="mt-3 overflow-x-auto rounded-lg bg-ink-50 p-3 text-xs text-ink-800">{JSON.stringify(last.answer, null, 2)}</pre>
          {purchase ? (
            <div className="mt-4 flex flex-wrap items-center gap-2">
              <span className="text-xs text-ink-500">Last purchase by {purchase.email}:</span>
              <button className={quiet} disabled={busy !== null} onClick={() => fire("Refund", { action: "refund", email: purchase.email, purchase_id: purchase.id })}>Refund</button>
              <button className={quiet} disabled={busy !== null} onClick={() => fire("Dispute", { action: "dispute", email: purchase.email, purchase_id: purchase.id })}>Open dispute</button>
              <button className={quiet} disabled={busy !== null} onClick={() => fire("Dispute won", { action: "dispute_won", email: purchase.email, purchase_id: purchase.id })}>Win dispute</button>
            </div>
          ) : null}
        </section>
      ) : null}

      <section className="mt-6 rounded-xl border border-ink-200 bg-white">
        <div className="flex flex-wrap items-center justify-between gap-3 px-6 pt-6">
          <h3 className="text-base font-semibold text-ink-900">Sandbox subscribers</h3>
          <button
            className={quiet}
            disabled={busy !== null}
            onClick={() => {
              if (confirm("Remove every sandbox subscriber, entitlement, unit and attempt of this app? Live data and other providers' test data are not touched.")) {
                setPurchase(null)
                fire("Reset sandbox", { action: "reset" })
              }
            }}
          >
            Reset sandbox
          </button>
        </div>
        <p className="px-6 pt-2 text-xs text-ink-500">
          Moving time forward shifts a subscriber's dates back and applies what came due: a trial converts, a period renews, a cancelled plan ends.
        </p>
        {subs.isLoading ? (
          <p className="p-6 text-sm text-ink-500">Loading…</p>
        ) : subs.error ? (
          <p className="p-6 text-sm text-danger-700">Subscribers could not be loaded. {(subs.error as Error).message}</p>
        ) : (subs.data ?? []).length === 0 ? (
          <p className="p-6 text-sm text-ink-500">No sandbox subscribers yet. Start a test purchase of a subscription above.</p>
        ) : (
          <div className="mt-4 overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="text-left text-[11px] font-bold uppercase tracking-wider text-ink-500">
                  <th className="px-6 py-2">Buyer</th>
                  <th className="px-6 py-2">Plan</th>
                  <th className="px-6 py-2">Status</th>
                  <th className="px-6 py-2">Period ends</th>
                  <th className="px-6 py-2">Make happen</th>
                  <th className="px-6 py-2">Move time forward</th>
                </tr>
              </thead>
              <tbody>
                {(subs.data ?? []).map((s) => (
                  <tr key={s.id} className="border-t border-ink-100 align-top">
                    <td className="px-6 py-3 text-ink-900">{s.email}</td>
                    <td className="px-6 py-3 text-ink-700">{nameOf(s.plan)}</td>
                    <td className="px-6 py-3 text-ink-700">
                      {STATUS[s.status] ?? s.status}
                      {s.cancel_at_period_end && s.status !== "canceled" ? ", will not renew" : ""}
                    </td>
                    <td className="px-6 py-3 text-ink-700 tabular-nums">
                      {s.current_period_end ? new Date(s.current_period_end).toLocaleString() : "Not set"}
                    </td>
                    <td className="px-6 py-3">
                      <div className="flex flex-wrap gap-2">
                        {LIFECYCLE.filter((l) => l.when(s)).map((l) => (
                          <button key={l.action} className={quiet} disabled={busy !== null} onClick={() => fire(`${l.label} for ${s.email}`, { action: l.action, email: s.email })}>
                            {l.label}
                          </button>
                        ))}
                      </div>
                    </td>
                    <td className="px-6 py-3">
                      <div className="flex flex-wrap gap-2">
                        {CLOCK.map((c) => (
                          <button key={c.days} className={quiet} disabled={busy !== null} onClick={() => fire(`${c.label} later for ${s.email}`, { action: "advance", email: s.email, days: c.days })}>
                            {c.label}
                          </button>
                        ))}
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  )
}
