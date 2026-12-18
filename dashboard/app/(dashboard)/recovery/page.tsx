"use client"

import { useEffect, useState } from "react"
import type { RecoveryFunnel } from "@/lib/recovery"

// Web abandon recovery settings + funnel (paycraft-web-abandon-recovery, T9). Enable recovery, pick the dedicated
// coupon + checkout URL (and optionally a verified sender), and watch the recovery funnel. The server
// (tenant_recovery_config_save, migration 246) re-validates everything.

type Coupon = { id: string; code: string; percent_off: number }
type Config = {
  enabled: boolean
  coupon_id: string | null
  from_name: string | null
  from_email: string | null
  sender_verified: boolean
  checkout_url: string | null
}

export default function RecoveryPage() {
  const [coupons, setCoupons] = useState<Coupon[]>([])
  const [funnel, setFunnel] = useState<RecoveryFunnel | null>(null)
  const [enabled, setEnabled] = useState(false)
  const [couponId, setCouponId] = useState<string>("")
  const [checkoutUrl, setCheckoutUrl] = useState("")
  const [fromName, setFromName] = useState("")
  const [fromEmail, setFromEmail] = useState("")
  const [senderVerified, setSenderVerified] = useState(false)
  const [msg, setMsg] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)

  useEffect(() => {
    fetch("/api/recovery").then((r) => r.json()).then((d: { config: Config | null; coupons: Coupon[]; funnel: RecoveryFunnel }) => {
      setCoupons(d.coupons)
      setFunnel(d.funnel)
      if (d.config) {
        setEnabled(d.config.enabled)
        setCouponId(d.config.coupon_id ?? "")
        setCheckoutUrl(d.config.checkout_url ?? "")
        setFromName(d.config.from_name ?? "")
        setFromEmail(d.config.from_email ?? "")
        setSenderVerified(d.config.sender_verified)
      }
    }).catch(() => setMsg("Couldn't load recovery settings."))
  }, [])

  async function save() {
    setSaving(true)
    setMsg(null)
    const res = await fetch("/api/recovery", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ enabled, couponId: couponId || null, checkoutUrl: checkoutUrl || null, fromName: fromName || null, fromEmail: fromEmail || null, senderVerified }),
    })
    const d = await res.json().catch(() => ({}))
    setSaving(false)
    setMsg(res.ok ? "Saved." : (d.error ?? "Couldn't save."))
  }

  const pct = funnel && funnel.messaged ? Math.round(funnel.recoveredRate * 100) : 0

  return (
    <div className="max-w-2xl mx-auto p-6 space-y-8">
      <div>
        <h1 className="text-xl font-semibold">Abandon recovery</h1>
        <p className="text-sm text-gray-500 mt-1">
          When a signed-in web buyer leaves checkout without paying, email them one AI-personalised win-back with a
          discount that deep-links back into checkout. Off by default.
        </p>
      </div>

      {funnel && (
        <div className="grid grid-cols-4 gap-3 text-center">
          {[
            ["Emailed", funnel.messaged],
            ["Clicked", funnel.clicked],
            ["Recovered", funnel.recovered],
            ["Recovered $", `$${(funnel.revenueCents / 100).toFixed(0)}`],
          ].map(([label, v]) => (
            <div key={label} className="rounded-xl border p-3">
              <div className="text-2xl font-bold">{v}</div>
              <div className="text-xs text-gray-500">{label}</div>
            </div>
          ))}
          <div className="col-span-4 text-xs text-gray-500">Recovery rate: {pct}% of emailed buyers subscribed.</div>
        </div>
      )}

      <div className="space-y-4">
        <label className="flex items-center gap-2">
          <input type="checkbox" checked={enabled} onChange={(e) => setEnabled(e.target.checked)} />
          <span className="font-medium">Send recovery emails</span>
        </label>

        <label className="block">
          <span className="text-sm font-medium">Recovery coupon</span>
          <select className="mt-1 w-full border rounded-lg p-2" value={couponId} onChange={(e) => setCouponId(e.target.value)}>
            <option value="">— pick a dedicated coupon —</option>
            {coupons.map((c) => <option key={c.id} value={c.id}>{c.code} ({c.percent_off}% off)</option>)}
          </select>
        </label>

        <label className="block">
          <span className="text-sm font-medium">Checkout page URL</span>
          <input className="mt-1 w-full border rounded-lg p-2" placeholder="https://yoursite.com/checkout" value={checkoutUrl} onChange={(e) => setCheckoutUrl(e.target.value)} />
        </label>

        <fieldset className="border rounded-xl p-4 space-y-2">
          <legend className="text-sm font-medium px-1">Sender (optional)</legend>
          <p className="text-xs text-gray-500">Leave blank to send from PayCraft's shared sender.</p>
          <input className="w-full border rounded-lg p-2" placeholder="From name" value={fromName} onChange={(e) => setFromName(e.target.value)} />
          <input className="w-full border rounded-lg p-2" placeholder="from@yourdomain.com" value={fromEmail} onChange={(e) => setFromEmail(e.target.value)} />
          <label className="flex items-center gap-2 text-sm">
            <input type="checkbox" checked={senderVerified} onChange={(e) => setSenderVerified(e.target.checked)} />
            This sender is verified with our email provider
          </label>
        </fieldset>

        <div className="flex items-center gap-3">
          <button onClick={save} disabled={saving} className="rounded-full bg-gray-900 text-white px-5 py-2 text-sm font-semibold disabled:opacity-50">
            {saving ? "Saving…" : "Save"}
          </button>
          {msg && <span className="text-sm text-gray-600">{msg}</span>}
        </div>
      </div>
    </div>
  )
}
