"use client"

import { couponReach } from "@/lib/coupon-reach"
import { Fragment, useState } from "react"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { useDashboard } from "@/components/app-providers"
import { CheckCircle2, Loader2, Plus, Tag, Trash2, X } from "lucide-react"

type Duration = "once" | "repeating" | "forever"

interface Coupon {
  id: string
  code: string
  name: string | null
  percent_off: number
  duration: Duration
  duration_in_months: number | null
  max_redemptions: number | null
  redeem_by: string | null
  applies_to_product_ids: string[]
  times_redeemed: number
  active: boolean
  created_at: string
  /**
   * Set by the Stripe sync. A coupon with no `stripe_coupon_id` exists in PayCraft and NOWHERE
   * at the provider, so a customer typing it at checkout gets no discount and no error. That is
   * the quietest failure on this screen, which is why it now has a column of its own.
   */
  stripe_coupon_id?: string | null
  stripe_promotion_code_id?: string | null
  razorpay_offer_id?: string | null
  googleplay_offer_ids?: Record<string, string> | null
  appstore_offer_ids?: Record<string, string> | null
}

interface ProductRef {
  id: string
  sku: string
  display_name: string
  interval: string | null
}

interface Redemption {
  id: string
  email: string
  sku: string | null
  mode: string
  kind: string
  created_at: string
}

/** Who used one code: every purchase it discounted (paid) or covered in full (granted), newest first. */
function CouponRedemptions({ couponId, products }: { couponId: string; products: ProductRef[] }) {
  const { tenantId, supabase } = useDashboard()
  const q = useQuery({
    queryKey: ["coupon-redemptions", tenantId, couponId],
    queryFn: async () => {
      const { data, error } = await supabase
        .from("coupon_redemptions")
        .select("id, email, sku, mode, kind, created_at")
        .eq("tenant_id", tenantId)
        .eq("coupon_id", couponId)
        .order("created_at", { ascending: false })
        .limit(100)
      if (error) throw new Error(error.message)
      return (data ?? []) as Redemption[]
    },
  })
  if (q.isLoading) return <p className="text-sm text-ink-500">Loading…</p>
  if (q.error) return <p className="text-sm text-danger-700">Redemptions could not be loaded. {(q.error as Error).message}</p>
  const rows = q.data ?? []
  if (rows.length === 0) return <p className="text-sm text-ink-500">Nobody has used this code yet.</p>
  const nameOf = (sku: string | null) => products.find((p) => p.sku === sku)?.display_name ?? sku ?? "Unknown product"
  return (
    <div>
      <table className="w-full text-sm">
        <thead>
          <tr className="text-left text-[11px] font-bold uppercase tracking-wider text-ink-500">
            <th className="py-1 pr-6">Buyer</th>
            <th className="py-1 pr-6">Product</th>
            <th className="py-1 pr-6">How</th>
            <th className="py-1 pr-6">When</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.id} className="border-t border-ink-100">
              <td className="py-2 pr-6 text-ink-900">{r.email}</td>
              <td className="py-2 pr-6 text-ink-700">{nameOf(r.sku)}</td>
              <td className="py-2 pr-6 text-ink-700">
                {r.kind === "granted" ? "Free, no payment" : "Paid with discount"}
                {r.mode === "test" ? <span className="ml-2 rounded-full border border-ink-200 px-2 py-0.5 text-[11px] text-ink-500">Test</span> : null}
              </td>
              <td className="py-2 pr-6 tabular-nums text-ink-500">{new Date(r.created_at).toLocaleString()}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <p className="mt-3 text-xs text-ink-500">
        {rows.length === 100 ? "Showing the latest 100. " : ""}Test purchases are listed but do not count toward the limit.
      </p>
    </div>
  )
}

export function CouponsManager() {
  const { tenantId, supabase } = useDashboard()
  const queryClient = useQueryClient()
  const couponsQuery = useQuery({
    queryKey: ["coupons", tenantId],
    queryFn: async () => {
      const { data, error } = await supabase.rpc("tenant_coupons_list", { p_tenant_id: tenantId })
      if (error) throw new Error(error.message)
      return (data ?? []) as Coupon[]
    },
  })
  const productsQuery = useQuery({
    queryKey: ["products", "refs", tenantId],
    queryFn: async () => {
      const { data, error } = await supabase
        .from("tenant_products")
        .select("id, sku, display_name, interval")
        .eq("tenant_id", tenantId)
        .eq("active", true)
        .order("display_order")
      if (error) throw new Error(error.message)
      return (data ?? []) as ProductRef[]
    },
  })
  const coupons = couponsQuery.data ?? []
  const products = productsQuery.data ?? []
  const deactivateMutation = useMutation({
    mutationFn: async (id: string) => {
      const res = await fetch(`/api/coupons/${id}`, { method: "DELETE" })
      if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error ?? `Deactivate failed (${res.status})`)
    },
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ["coupons", tenantId] }),
  })
  const [openCoupon, setOpenCoupon] = useState<string | null>(null)
  const [creating, setCreating] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [draft, setDraft] = useState<{
    code: string
    name: string
    percent_off: number
    duration: Duration
    duration_in_months: number | null
    max_redemptions: number | null
    redeem_by: string
    applies_to_product_ids: string[]
  }>({
    code: "",
    name: "",
    percent_off: 25,
    duration: "once",
    duration_in_months: null,
    max_redemptions: null,
    redeem_by: "",
    applies_to_product_ids: [],
  })
  const [showForm, setShowForm] = useState(false)

  async function save() {
    setCreating(true)
    setError(null)
    try {
      const res = await fetch("/api/coupons", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          ...draft,
          redeem_by: draft.redeem_by ? new Date(draft.redeem_by).toISOString() : null,
        }),
      })
      const data = await res.json()
      if (!res.ok) throw new Error(data.error ?? "save failed")
      // One request per store (Cloudflare caps sub-requests per invocation). A store that fails is reported, the
      // coupon itself is already saved.
      const failed: string[] = []
      for (const provider of (data.providers ?? []) as string[]) {
        const sync = await fetch(`/api/coupons/${data.id}/sync?provider=${provider}`, { method: "POST" })
        if (!sync.ok) failed.push(provider)
      }
      if (failed.length) setError(`Saved, but syncing to ${failed.join(", ")} failed — save again to retry.`)
      await queryClient.invalidateQueries({ queryKey: ["coupons", tenantId] })
      setShowForm(false)
      setDraft({
        code: "",
        name: "",
        percent_off: 25,
        duration: "once",
        duration_in_months: null,
        max_redemptions: null,
        redeem_by: "",
        applies_to_product_ids: [],
      })
    } catch (e: any) {
      setError(String(e.message ?? e))
    } finally {
      setCreating(false)
    }
  }

  function deactivate(id: string) {
    if (!confirm("Deactivate this coupon? Existing redemptions stay intact.")) return
    deactivateMutation.mutate(id)
  }

  return (
    <div>
      <div className="mb-8 pt-6 flex flex-col gap-4 sm:flex-row sm:justify-between sm:items-end lg:pt-10">
        <div>
          <h2 className="text-2xl font-bold text-ink-900 tracking-tight flex items-center gap-3">
            <Tag className="w-6 h-6 text-brand-600" />
            Coupons
          </h2>
          <p className="text-sm text-ink-500 mt-1">
            Code-based discounts your customers type at checkout. Recurring
            subscriptions continue automatically — Stripe applies the discount
            for the duration you set.
          </p>
        </div>
        <button
          onClick={() => setShowForm((v) => !v)}
          className="self-start whitespace-nowrap px-4 py-2 text-sm font-semibold bg-brand-600 text-white rounded-lg hover:bg-brand-700 shadow-sm active:scale-[0.98] transition-all flex items-center gap-2"
        >
          {showForm ? <X className="w-4 h-4" /> : <Plus className="w-4 h-4" />}
          {showForm ? "Cancel" : "New coupon"}
        </button>
      </div>

      {showForm && (
        <div className="mb-8 p-8 bg-white border border-ink-200 rounded-xl space-y-6">
          <h3 className="text-lg font-bold text-ink-900">Create coupon</h3>

          <div className="grid grid-cols-2 gap-6">
            <div className="space-y-2">
              <label className="text-[11px] font-bold uppercase tracking-wider text-ink-500 block">
                Code (customer-typed)
              </label>
              <input
                value={draft.code}
                onChange={(e) =>
                  setDraft({ ...draft, code: e.target.value.toUpperCase().replace(/\s+/g, "") })
                }
                placeholder="WELCOME25"
                className="w-full px-4 py-2.5 bg-ink-50/50 border border-ink-200 rounded-lg text-sm font-mono uppercase focus:outline-none focus:border-brand-500"
              />
            </div>
            <div className="space-y-2">
              <label className="text-[11px] font-bold uppercase tracking-wider text-ink-500 block">
                Display name (optional)
              </label>
              <input
                value={draft.name}
                onChange={(e) => setDraft({ ...draft, name: e.target.value })}
                placeholder="Launch week"
                className="w-full px-4 py-2.5 bg-ink-50/50 border border-ink-200 rounded-lg text-sm focus:outline-none focus:border-brand-500"
              />
            </div>
          </div>

          <div className="grid grid-cols-1 gap-6 sm:grid-cols-3">
            <div className="space-y-2">
              <label className="text-[11px] font-bold uppercase tracking-wider text-ink-500 block">
                Percent off
              </label>
              <div className="relative">
                <input
                  type="number"
                  min={1}
                  max={100}
                  value={draft.percent_off}
                  onChange={(e) =>
                    setDraft({ ...draft, percent_off: parseInt(e.target.value || "25") })
                  }
                  className="w-full pl-4 pr-10 py-2.5 bg-ink-50/50 border border-ink-200 rounded-lg text-sm focus:outline-none focus:border-brand-500"
                />
                <span className="absolute right-4 top-2.5 text-ink-400">%</span>
              </div>
            </div>
            <div className="space-y-2">
              <label className="text-[11px] font-bold uppercase tracking-wider text-ink-500 block">
                Duration
              </label>
              <select
                value={draft.duration}
                onChange={(e) => {
                  const next = e.target.value as Duration
                  setDraft({
                    ...draft,
                    duration: next,
                    duration_in_months: next === "repeating" ? draft.duration_in_months ?? 3 : null,
                  })
                }}
                className="w-full px-4 py-2.5 bg-ink-50/50 border border-ink-200 rounded-lg text-sm focus:outline-none focus:border-brand-500"
              >
                <option value="once">Once — first invoice only</option>
                <option value="repeating">Repeating — N months then drops off</option>
                <option value="forever">Forever — every invoice</option>
              </select>
            </div>
            {draft.duration === "repeating" && (
              <div className="space-y-2">
                <label className="text-[11px] font-bold uppercase tracking-wider text-ink-500 block">
                  Months
                </label>
                <input
                  type="number"
                  min={1}
                  max={36}
                  value={draft.duration_in_months ?? 3}
                  onChange={(e) =>
                    setDraft({
                      ...draft,
                      duration_in_months: parseInt(e.target.value || "3"),
                    })
                  }
                  className="w-full px-4 py-2.5 bg-ink-50/50 border border-ink-200 rounded-lg text-sm focus:outline-none focus:border-brand-500"
                />
              </div>
            )}
          </div>

          <div className="grid grid-cols-2 gap-6">
            <div className="space-y-2">
              <label className="text-[11px] font-bold uppercase tracking-wider text-ink-500 block">
                Expires at (optional)
              </label>
              <input
                type="datetime-local"
                value={draft.redeem_by}
                onChange={(e) => setDraft({ ...draft, redeem_by: e.target.value })}
                className="w-full px-4 py-2.5 bg-ink-50/50 border border-ink-200 rounded-lg text-sm focus:outline-none focus:border-brand-500"
              />
            </div>
            <div className="space-y-2">
              <label className="text-[11px] font-bold uppercase tracking-wider text-ink-500 block">
                Max redemptions (optional)
              </label>
              <input
                type="number"
                min={1}
                value={draft.max_redemptions ?? ""}
                onChange={(e) =>
                  setDraft({
                    ...draft,
                    max_redemptions: e.target.value ? parseInt(e.target.value) : null,
                  })
                }
                placeholder="unlimited"
                className="w-full px-4 py-2.5 bg-ink-50/50 border border-ink-200 rounded-lg text-sm focus:outline-none focus:border-brand-500"
              />
            </div>
          </div>

          <div className="space-y-3">
            <label className="text-[11px] font-bold uppercase tracking-wider text-ink-500 block">
              Applies to (leave empty for all products)
            </label>
            <div className="grid grid-cols-2 gap-2 max-h-48 overflow-y-auto p-3 bg-ink-50/50 border border-ink-200 rounded-lg">
              {products.length === 0 && (
                <p className="text-xs text-ink-400 italic col-span-2">
                  No products yet — create some first, then come back.
                </p>
              )}
              {products.map((p) => {
                const selected = draft.applies_to_product_ids.includes(p.id)
                return (
                  <label
                    key={p.id}
                    className={`flex items-center gap-2 px-3 py-2 rounded-lg cursor-pointer text-sm transition-all ${
                      selected
                        ? "bg-brand-50 border border-brand-200 text-brand-900"
                        : "bg-white border border-ink-200 hover:border-ink-300"
                    }`}
                  >
                    <input
                      type="checkbox"
                      checked={selected}
                      onChange={(e) => {
                        if (e.target.checked) {
                          setDraft({
                            ...draft,
                            applies_to_product_ids: [...draft.applies_to_product_ids, p.id],
                          })
                        } else {
                          setDraft({
                            ...draft,
                            applies_to_product_ids: draft.applies_to_product_ids.filter(
                              (x) => x !== p.id,
                            ),
                          })
                        }
                      }}
                    />
                    <span className="flex-1">{p.display_name}</span>
                    <span className="text-[10px] font-mono text-ink-400">{p.sku}</span>
                  </label>
                )
              })}
            </div>
          </div>

          {error && (
            <div className="rounded-lg bg-danger-50 border border-danger-200 px-4 py-3 text-sm text-danger-700">
              {error}
            </div>
          )}

          <div className="flex justify-end gap-3">
            <button
              type="button"
              onClick={() => setShowForm(false)}
              className="px-4 py-2 text-sm font-semibold text-ink-600 hover:bg-ink-50 rounded-lg transition-colors"
            >
              Cancel
            </button>
            <button
              onClick={save}
              disabled={creating || !draft.code.trim() || !draft.percent_off}
              className="px-4 py-2 text-sm font-semibold bg-brand-600 text-white rounded-lg hover:bg-brand-700 disabled:opacity-50 disabled:cursor-not-allowed flex items-center gap-2"
            >
              {creating ? "Creating…" : "Create coupon"}
            </button>
          </div>
        </div>
      )}

      {deactivateMutation.isError && (
        <div role="alert" className="mb-4 rounded-lg bg-danger-50 border border-danger-200 px-4 py-3 text-sm text-danger-700">
          {deactivateMutation.error.message}
        </div>
      )}
      <div className="bg-white border border-ink-200 rounded-xl overflow-hidden">
        {couponsQuery.isPending ? (
          <div role="status" aria-busy="true" className="animate-pulse divide-y divide-ink-100">
            <span className="sr-only">Loading coupons…</span>
            {[0, 1, 2].map((i) => (
              <div key={i} className="flex items-center gap-6 px-6 py-4">
                <div className="h-4 w-28 rounded bg-ink-200/70" />
                <div className="h-4 flex-1 rounded bg-ink-100" />
                <div className="h-4 w-16 rounded bg-ink-200/70" />
              </div>
            ))}
          </div>
        ) : couponsQuery.isError ? (
          <div role="alert" className="p-8 text-center text-sm text-danger-700">
            Couldn&rsquo;t load coupons: {couponsQuery.error.message}{" "}
            <button onClick={() => couponsQuery.refetch()} className="font-semibold underline">
              Retry
            </button>
          </div>
        ) : coupons.length === 0 ? (
          <div className="p-12 text-center">
            <Tag className="w-10 h-10 text-ink-300 mx-auto mb-3" />
            <h3 className="text-sm font-bold text-ink-700 mb-1">No coupons yet</h3>
            <p className="text-xs text-ink-500">
              Create one to give customers a discount code at checkout. Stripe handles
              the recurring application automatically.
            </p>
          </div>
        ) : (
          <table className="w-full text-sm">
            <thead className="bg-ink-50 border-b border-ink-100">
              <tr className="text-left text-[11px] uppercase tracking-wider text-ink-500 font-bold">
                <th className="px-6 py-3">Code</th>
                <th className="px-6 py-3">Discount</th>
                <th className="px-6 py-3">Duration</th>
                <th className="px-6 py-3">Applies to</th>
                <th className="px-6 py-3">Redemptions</th>
                <th className="px-6 py-3">At provider</th>
                <th className="px-6 py-3">Status</th>
                <th className="px-6 py-3"></th>
              </tr>
            </thead>
            <tbody className="divide-y divide-ink-100">
              {coupons.map((c) => {
                const expired =
                  c.redeem_by !== null && new Date(c.redeem_by) <= new Date()
                const exhausted =
                  c.max_redemptions !== null && c.times_redeemed >= c.max_redemptions
                const status = !c.active
                  ? { label: "Inactive", className: "bg-ink-100 text-ink-600" }
                  : expired
                    ? { label: "Expired", className: "bg-warning-100 text-warning-800" }
                    : exhausted
                      ? { label: "Exhausted", className: "bg-warning-100 text-warning-800" }
                      : { label: "Active", className: "bg-success-100 text-success-800" }
                return (
                  <Fragment key={c.id}>
                  <tr className="hover:bg-ink-50/50">
                    <td className="px-6 py-3 font-mono font-bold text-ink-900">{c.code}</td>
                    <td className="px-6 py-3 text-ink-700">{c.percent_off}% off</td>
                    <td className="px-6 py-3 text-ink-500">
                      {c.duration === "once"
                        ? "Once"
                        : c.duration === "repeating"
                          ? `${c.duration_in_months}mo`
                          : "Forever"}
                    </td>
                    <td className="px-6 py-3 text-ink-500">
                      {c.applies_to_product_ids.length === 0
                        ? "All products"
                        : `${c.applies_to_product_ids.length} product${c.applies_to_product_ids.length === 1 ? "" : "s"}`}
                    </td>
                    <td className="px-6 py-3 text-ink-700 font-mono text-xs">
                      <button
                        type="button"
                        onClick={() => setOpenCoupon(openCoupon === c.id ? null : c.id)}
                        aria-expanded={openCoupon === c.id}
                        className="underline decoration-dotted underline-offset-4 hover:text-ink-900"
                        title="Show who used this code"
                      >
                        {c.times_redeemed}
                        {c.max_redemptions !== null && ` / ${c.max_redemptions}`}
                      </button>
                    </td>
                    {/* AT PROVIDER. A code no provider knows is inert at checkout: the customer types it,
                        nothing happens, and no error is raised anywhere — so it says so in words. NEUTRAL
                        rather than red: an unsynced code is usually work not yet done, not something broken. */}
                    <td className="px-6 py-3">
                      {couponReach(c).length > 0 ? (
                        <span className="flex flex-wrap gap-x-3 gap-y-1">
                          {couponReach(c).map((p) => (
                            <span key={p} className="inline-flex items-center gap-1.5 text-xs text-ink-700">
                              <span className="h-1.5 w-1.5 rounded-full bg-success-500" />
                              {p}
                            </span>
                          ))}
                        </span>
                      ) : (
                        <span
                          className="inline-flex items-center gap-1.5 rounded-full border border-ink-200 px-2 py-0.5 text-[11px] text-ink-500"
                          title="Not created at a provider yet. At web checkout it still applies to card payments and one-time Razorpay payments; a Razorpay plan and the app stores need it synced."
                        >
                          Not synced
                        </span>
                      )}
                    </td>
                    <td className="px-6 py-3">
                      <span
                        className={`px-2 py-1 rounded-full text-[10px] uppercase tracking-wider font-bold ${status.className}`}
                      >
                        {status.label}
                      </span>
                    </td>
                    <td className="px-6 py-3">
                      {c.active && (
                        <button
                          onClick={() => deactivate(c.id)}
                          disabled={deactivateMutation.isPending}
                          aria-busy={deactivateMutation.isPending && deactivateMutation.variables === c.id}
                          className="p-2 text-ink-400 hover:text-danger-600 hover:bg-danger-50 rounded transition-colors disabled:opacity-50"
                          title="Deactivate"
                        >
                          {deactivateMutation.isPending && deactivateMutation.variables === c.id ? (
                            <Loader2 className="w-4 h-4 animate-spin" />
                          ) : (
                            <Trash2 className="w-4 h-4" />
                          )}
                        </button>
                      )}
                    </td>
                  </tr>
                  {openCoupon === c.id ? (
                    <tr>
                      <td colSpan={8} className="bg-ink-50/60 px-6 py-4">
                        <CouponRedemptions couponId={c.id} products={products} />
                      </td>
                    </tr>
                  ) : null}
                  </Fragment>
                )
              })}
            </tbody>
          </table>
        )}
      </div>
    </div>
  )
}
