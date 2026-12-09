"use client"

import { useEffect, useState } from "react"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { useDashboard } from "@/components/app-providers"
import { AlertTriangle, CheckCircle2, Loader2, ShieldCheck } from "lucide-react"
import {
  ENFORCEMENT_MESSAGES,
  MODE_COPY,
  MODES,
  refusesSoon,
  validateEnforcement,
  type EnforcementDraft,
  type Mode,
  type SecurityStatus,
} from "@/lib/identity-enforcement"

/**
 * Settings ▸ Security (paycraft-device-identity-hardening AC-10): tenants.identity_enforcement off | warn | enforce,
 * with an optional enforce_after (warn only). Reads 242's tenant_identity_enforcement_status through
 * /api/settings/security — would-refuse counts per surface (7 / 30 days) and active installs by SDK version — and
 * saves through 239's admin-gated RPC. Moving to Enforce (or a date) over real would-refuse traffic shows the count
 * and sends it back as confirm_would_refuse; a 409 means the count moved, so the card refetches and asks again.
 */

// Surface names are the third argument of _identity_gate (240's RPCs) and deviceCaller (edge functions).
const SURFACE_LABEL: Record<string, string> = {
  is_premium: "Premium check",
  check_premium: "Premium check (device)",
  entitlement_owns: "Entitlements",
  balance: "Credits & allowance",
  transfer_to_device: "Move to this device",
  sign_out_device: "Sign out a device",
  revoke_device: "Remove a device",
  get_active_devices: "Device list",
  get_billing_issue: "Billing issue link",
  winback: "Win-back offer",
  "ad-reward": "Ad reward",
  "attribution-ids": "Ad attribution",
  events: "Paywall events",
  "checkout-initiate": "Checkout offer",
}
const surfaceLabel = (s: string) => SURFACE_LABEL[s] ?? s

const BADGE: Record<Mode, string> = {
  off: "bg-ink-100 text-ink-700 border-ink-200",
  warn: "bg-warning-50 text-warning-700 border-warning-500/40",
  enforce: "bg-danger-50 text-danger-700 border-danger-500/40",
}

const num = (n: number) => n.toLocaleString()
const day = (iso: string) =>
  new Date(iso).toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" })
// <input type="date"> speaks YYYY-MM-DD; the stored value is a timestamp.
const dateOnly = (iso: string | null) => (iso ? iso.slice(0, 10) : null)

type SaveError = Error & { code?: string }

export function SecurityCard() {
  const { tenantId } = useDashboard()
  const qc = useQueryClient()
  const key = ["security", tenantId]
  const statusQuery = useQuery<SecurityStatus>({
    queryKey: key,
    queryFn: async () => {
      const res = await fetch("/api/settings/security")
      const body = await res.json().catch(() => ({}))
      if (!res.ok) throw new Error(ENFORCEMENT_MESSAGES[body?.error] ?? body?.error ?? `Couldn't load (${res.status})`)
      return body as SecurityStatus
    },
  })
  const data = statusQuery.data
  const [draft, setDraft] = useState<EnforcementDraft>({ mode: "warn", enforce_after: null })
  const [confirming, setConfirming] = useState(false)
  const [error, setError] = useState<string | null>(null)
  useEffect(() => {
    if (data) setDraft({ mode: data.mode, enforce_after: dateOnly(data.enforce_after) })
  }, [data])

  const save = useMutation({
    mutationFn: async (confirm?: number) => {
      // An untouched date keeps the stored timestamp (set over the API it may carry a time of day).
      const enforce_after =
        draft.enforce_after && draft.enforce_after === dateOnly(data?.enforce_after ?? null) ? data!.enforce_after : draft.enforce_after
      const res = await fetch("/api/settings/security", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ mode: draft.mode, enforce_after, confirm_would_refuse: confirm }),
      })
      const body = await res.json().catch(() => ({}))
      if (!res.ok) throw Object.assign(new Error(body?.error ?? "save_failed"), { code: body?.error }) as SaveError
      return body as SecurityStatus
    },
    onSuccess: (s) => {
      qc.setQueryData(key, s)
      setConfirming(false)
      setError(null)
    },
    onError: async (e: SaveError) => {
      setError(ENFORCEMENT_MESSAGES[e.code ?? ""] ?? "Couldn't save — try again.")
      if (e.code === "confirm_would_refuse") {
        await statusQuery.refetch()
        setConfirming(true)
      } else {
        setConfirming(false)
      }
    },
  })

  const canEdit = data?.can_edit === true
  // A refetch in flight counts as busy: after a 409 "count moved" the confirm button must not submit the stale count again.
  const busy = save.isPending || statusQuery.isFetching
  const dirty = !!data && (draft.mode !== data.mode || draft.enforce_after !== dateOnly(data.enforce_after))
  const count = data?.would_refuse_7d ?? 0

  const pickMode = (mode: Mode) => {
    setDraft((d) => ({ mode, enforce_after: mode === "warn" ? d.enforce_after : null }))
    setConfirming(false)
    setError(null)
  }
  const onSave = () => {
    const bad = validateEnforcement(draft)
    if (bad) return setError(ENFORCEMENT_MESSAGES[bad])
    setError(null)
    if (refusesSoon(draft) && count > 0) return setConfirming(true)
    save.mutate(undefined)
  }

  return (
    <section
      className="bg-white rounded-xl border border-ink-200 shadow-sm overflow-hidden"
      data-testid="security-card"
      aria-labelledby="security-card-title"
    >
      <div className="p-6 border-b border-ink-100">
        <div className="flex items-center gap-3">
          <div className="w-8 h-8 rounded-md bg-ink-100 text-ink-600 flex items-center justify-center flex-shrink-0">
            <ShieldCheck className="w-4 h-4" strokeWidth={2} />
          </div>
          <div>
            <h3 id="security-card-title" className="text-lg font-bold text-ink-900">Security</h3>
            <p className="text-sm text-ink-500 mt-0.5">Who counts as the subscriber on this device?</p>
          </div>
        </div>
      </div>

      <div className="p-6 space-y-6">
        <p className="text-xs text-ink-500">
          A device is &ldquo;verified&rdquo; when your app&rsquo;s own sign-in proved its email (Google/Apple or your auth
          issuer). Unverified devices only claimed an email.
        </p>

        {statusQuery.isPending && (
          <div role="status" aria-busy="true" className="flex items-center gap-2 text-xs text-ink-500 py-6 justify-center">
            <Loader2 className="w-4 h-4 animate-spin" /> Loading security settings…
          </div>
        )}

        {statusQuery.isError && (
          <p role="alert" className="text-xs text-danger-700">
            Couldn&rsquo;t load security settings: {statusQuery.error.message}{" "}
            <button type="button" onClick={() => statusQuery.refetch()} className="font-semibold underline">
              Retry
            </button>
          </p>
        )}

        {data && (
          <>
            <fieldset disabled={!canEdit || busy} className="space-y-3">
              <legend className="sr-only">Identity enforcement</legend>
              {MODES.map((m) => (
                <div key={m}>
                  <label className="flex items-start gap-3 cursor-pointer">
                    <input
                      type="radio"
                      name="identity-enforcement"
                      value={m}
                      aria-label={MODE_COPY[m].label}
                      checked={draft.mode === m}
                      onChange={() => pickMode(m)}
                      className="mt-0.5 accent-brand-600"
                    />
                    <span className="w-20 flex-shrink-0">
                      <span className="text-sm font-bold text-ink-900">{MODE_COPY[m].label}</span>
                      {m === "warn" && (
                        <span className="block mt-1 w-fit text-[10px] font-bold uppercase tracking-wider rounded px-1.5 py-0.5 bg-brand-50 text-brand-700">
                          Recommended
                        </span>
                      )}
                    </span>
                    <span className={`text-xs ${m === "enforce" ? "text-danger-700" : "text-ink-600"}`}>
                      {MODE_COPY[m].consequence}
                    </span>
                  </label>
                  {m === "warn" && draft.mode === "warn" && (
                    <div className="ml-[7.25rem] mt-2 flex flex-wrap items-center gap-2">
                      <label htmlFor="security-enforce-after" className="text-xs font-semibold text-ink-700">
                        Start enforcing on
                      </label>
                      <input
                        id="security-enforce-after"
                        type="date"
                        value={draft.enforce_after ?? ""}
                        onChange={(e) => {
                          setDraft((d) => ({ ...d, enforce_after: e.target.value || null }))
                          setConfirming(false)
                        }}
                        className="border border-ink-200 rounded-lg text-sm px-2 py-1 focus:ring-2 focus:ring-brand-600/20 focus:border-brand-600 outline-none bg-white"
                      />
                      <span className="text-[11px] text-ink-500">optional · Warn only; a past date enforces now</span>
                    </div>
                  )}
                </div>
              ))}
            </fieldset>

            <p className="text-xs text-ink-700 flex items-center gap-2" data-testid="security-current">
              Current:
              <span className={`inline-flex items-center rounded-full border px-2 py-0.5 text-[11px] font-bold ${BADGE[data.effective_mode]}`}>
                {MODE_COPY[data.mode].label}
                {data.mode === "warn" && data.enforce_after &&
                  (data.effective_mode === "enforce"
                    ? ` · enforcing since ${day(data.enforce_after)}`
                    : ` · enforcing from ${day(data.enforce_after)}`)}
              </span>
            </p>

            <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
              <div>
                {data.would_refuse.length === 0 ? (
                  <>
                    <p className="text-xs font-bold text-ink-900 mb-2">Would have been refused</p>
                    <p className="text-xs text-success-700 flex items-center gap-1.5">
                      <CheckCircle2 className="w-4 h-4" /> Nothing would have been refused yet.
                    </p>
                  </>
                ) : (
                  <table className="w-full text-xs tabular-nums">
                    <caption className="text-left text-[11px] text-ink-500 caption-bottom pt-2">
                      One count per device, per surface, per day.
                    </caption>
                    <thead>
                      <tr className="border-b border-ink-200 text-ink-500">
                        <th className="text-left font-bold text-ink-900 py-1.5">Would have been refused</th>
                        <th className="text-right font-semibold py-1.5 pl-3">Last 7 days</th>
                        <th className="text-right font-semibold py-1.5 pl-3">Last 30 days</th>
                      </tr>
                    </thead>
                    <tbody>
                      {data.would_refuse.map((r) => (
                        <tr key={r.surface} className="border-b border-ink-100 last:border-0">
                          <td className="py-1.5 text-ink-700">{surfaceLabel(r.surface)}</td>
                          <td className="py-1.5 text-right text-ink-900">{num(r.d7)}</td>
                          <td className="py-1.5 text-right text-ink-900">{num(r.d30)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                )}
              </div>

              <div>
                {data.installs.length === 0 ? (
                  <>
                    <p className="text-xs font-bold text-ink-900 mb-2">Active installs by SDK version</p>
                    <p className="text-xs text-ink-500">No active installs yet.</p>
                  </>
                ) : (
                  <table className="w-full text-xs tabular-nums">
                    <thead>
                      <tr className="border-b border-ink-200 text-ink-500">
                        <th className="text-left font-bold text-ink-900 py-1.5">Active installs by SDK version</th>
                        <th className="text-right font-semibold py-1.5 pl-3">Verified</th>
                        <th className="text-right font-semibold py-1.5 pl-3">Unverified</th>
                      </tr>
                    </thead>
                    <tbody>
                      {data.installs.map((r) => (
                        <tr
                          key={r.sdk_version ?? "older"}
                          className={`border-b border-ink-100 last:border-0 ${r.sdk_version == null ? "bg-warning-50" : ""}`}
                        >
                          <td className="py-1.5 px-1 text-ink-700">
                            {r.sdk_version ?? (
                              <>
                                Older SDK (no version reported)
                                <span className="block text-[10px] text-warning-700">
                                  Can&rsquo;t show a sign-in prompt — needs SDK 3.1.0 or later.
                                </span>
                              </>
                            )}
                          </td>
                          <td className="py-1.5 text-right text-ink-900">{num(r.verified)}</td>
                          <td className="py-1.5 px-1 text-right text-ink-900">{num(r.unverified)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                )}
              </div>
            </div>

            {confirming && canEdit && count > 0 && (
              <div role="alertdialog" aria-labelledby="security-confirm-title" className="rounded-lg border border-warning-500/50 bg-warning-50 p-4 space-y-3">
                <p id="security-confirm-title" className="text-sm font-bold text-ink-900 flex items-center gap-2">
                  <AlertTriangle className="w-4 h-4 text-warning-600 flex-shrink-0" />
                  {num(count)} {count === 1 ? "request" : "requests"} in the last 7 days would have been refused.
                </p>
                <p className="text-xs text-ink-700">
                  {draft.mode === "warn" && draft.enforce_after && Date.parse(draft.enforce_after) > Date.now()
                    ? `From ${day(draft.enforce_after)}, enforcing removes premium from those devices until their user signs in.`
                    : "Enforcing now removes premium from those devices until their user signs in."}
                </p>
                <div className="flex items-center justify-between gap-2">
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => setConfirming(false)}
                    className="px-3 py-1.5 text-xs font-semibold border border-ink-200 rounded-lg bg-white hover:bg-ink-50 disabled:opacity-60"
                  >
                    Cancel
                  </button>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => save.mutate(count)}
                    className="px-4 py-1.5 text-xs font-bold bg-danger-600 text-white rounded-lg hover:bg-danger-700 disabled:opacity-60 flex items-center gap-1.5"
                  >
                    {busy && <Loader2 className="w-3 h-3 animate-spin" />}
                    Enforce anyway — {num(count)} {count === 1 ? "refusal" : "refusals"}
                  </button>
                </div>
              </div>
            )}

            {error && (
              <p role="alert" className="text-xs text-danger-600">
                {error}
              </p>
            )}

            <div className="flex items-center justify-between gap-3">
              {!canEdit ? (
                <p className="text-xs text-ink-500">{ENFORCEMENT_MESSAGES.forbidden}</p>
              ) : (
                <span />
              )}
              <button
                type="button"
                disabled={!canEdit || busy || !dirty || confirming}
                onClick={onSave}
                className="px-4 py-1.5 text-xs font-bold bg-brand-600 text-white rounded-lg hover:bg-brand-700 disabled:opacity-60 disabled:cursor-not-allowed flex items-center gap-1.5"
              >
                {busy && !confirming && <Loader2 className="w-3 h-3 animate-spin" />}
                Save
              </button>
            </div>
          </>
        )}
      </div>
    </section>
  )
}
