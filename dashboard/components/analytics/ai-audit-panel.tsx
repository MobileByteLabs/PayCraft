import React, { useState } from "react"
import { clsx } from "clsx"
import { Sparkles } from "lucide-react"

/**
 * What Claude found about this app's users (paycraft-ga4-analytics-audit D7) — `analytics_findings`, written by the
 * weekly digest and by /idea-paycraft-analytics. Each finding moves along a lifecycle (migration 230): suggested →
 * in progress → implemented → verified, or dismissed. Active ones come first; an admin moves a finding here, with a
 * note saying what was done, how it was confirmed, or why it was dismissed.
 */
export type FindingStatus = "suggested" | "in_progress" | "implemented" | "verified" | "dismissed"

export type AuditFinding = {
  id: string
  kind: string
  severity: "critical" | "high" | "medium" | "low"
  title: string
  summary: string | null
  proposed_fix: string | null
  status: FindingStatus
  fixed_note: string | null
  source: "digest" | "command"
  window_start: string
  window_end: string
  created_at: string
  status_changed_at?: string | null
}

const SEVERITY_TONE: Record<AuditFinding["severity"], string> = {
  critical: "bg-danger-50 text-danger-700 ring-danger-100",
  high: "bg-warning-50 text-warning-700 ring-warning-100",
  medium: "bg-info-50 text-info-700 ring-info-100",
  low: "bg-ink-50 text-ink-600 ring-ink-100",
}

export const STATUS_LABEL: Record<FindingStatus, string> = {
  suggested: "Suggested",
  in_progress: "In progress",
  implemented: "Implemented",
  verified: "Verified",
  dismissed: "Dismissed",
}

const STATUS_TONE: Record<FindingStatus, string> = {
  suggested: "bg-info-50 text-info-700 ring-info-100",
  in_progress: "bg-warning-50 text-warning-700 ring-warning-100",
  implemented: "bg-brand-50 text-brand-700 ring-brand-100",
  verified: "bg-success-50 text-success-700 ring-success-100",
  dismissed: "bg-ink-50 text-ink-500 ring-ink-100",
}

/** What a move to each status asks for in its note. Suggested and in progress need none. */
const NOTE_PROMPT: Partial<Record<FindingStatus, string>> = {
  implemented: "What was done (file, release, setting)",
  verified: "How the data confirms it worked",
  dismissed: "Why it won't be done",
}

const ORDER: FindingStatus[] = ["in_progress", "suggested", "implemented", "verified", "dismissed"]
const isActive = (s: FindingStatus) => s === "suggested" || s === "in_progress"

export function AiAuditPanel({
  findings,
  onSetStatus,
}: {
  findings: AuditFinding[]
  /** Moves a finding; rejects with a message to show when the change was refused. Absent = read-only. */
  onSetStatus?: (id: string, status: FindingStatus, note: string) => Promise<void>
}) {
  const sorted = [...findings].sort((a, b) =>
    ORDER.indexOf(a.status) - ORDER.indexOf(b.status) || b.created_at.localeCompare(a.created_at))
  const counts = ORDER.map((s) => [s, findings.filter((f) => f.status === s).length] as const).filter(([, n]) => n > 0)
  return (
    <section className="overflow-hidden rounded-xl border border-ink-200 bg-white shadow-sm" aria-labelledby="ai-audit-h">
      <div className="flex flex-wrap items-start gap-3 border-b border-ink-100 px-6 py-4">
        <span className="rounded-lg bg-brand-50 p-1.5 text-brand-600"><Sparkles className="h-4 w-4" strokeWidth={2} /></span>
        <div className="min-w-0 flex-1">
          <h3 id="ai-audit-h" className="text-base font-bold text-ink-900">AI audit</h3>
          <p className="mt-0.5 text-[11px] text-ink-500">What Claude found in this app&apos;s GA4 and payment data, and where each one stands</p>
        </div>
        {counts.length > 0 && (
          <ul className="flex flex-wrap gap-1.5" aria-label="Findings by status">
            {counts.map(([s, n]) => (
              <li key={s} className={clsx("rounded-md px-2 py-0.5 text-[11px] font-semibold ring-1 ring-inset", STATUS_TONE[s])}>
                {n} {STATUS_LABEL[s].toLowerCase()}
              </li>
            ))}
          </ul>
        )}
      </div>
      {sorted.length === 0 ? (
        <p className="m-4 rounded-lg border border-dashed border-ink-200 px-4 py-6 text-sm text-ink-500">
          No findings yet. The weekly digest adds them, and running <code className="font-mono">/idea-paycraft-analytics</code> audits
          this app now and fixes what it finds.
        </p>
      ) : (
        <ul className="divide-y divide-ink-100" aria-label="AI audit findings">
          {sorted.map((f) => <FindingRow key={f.id} f={f} onSetStatus={onSetStatus} />)}
        </ul>
      )}
    </section>
  )
}

function FindingRow({ f, onSetStatus }: { f: AuditFinding; onSetStatus?: (id: string, s: FindingStatus, note: string) => Promise<void> }) {
  const [next, setNext] = useState<FindingStatus | null>(null)
  const [note, setNote] = useState("")
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const prompt = next ? NOTE_PROMPT[next] : undefined
  const save = async () => {
    if (!next || !onSetStatus) return
    if (prompt && !note.trim() && !f.fixed_note) return setError(`${prompt} — required.`)
    setBusy(true)
    setError(null)
    try {
      await onSetStatus(f.id, next, note.trim())
      setNext(null)
      setNote("")
    } catch (e) {
      setError((e as Error).message)
    } finally {
      setBusy(false)
    }
  }
  return (
    <li className={clsx("px-6 py-4", !isActive(f.status) && "bg-ink-50/40")}>
      <div className="flex flex-wrap items-center gap-2">
        <span className={clsx("rounded-md px-2 py-0.5 text-[11px] font-bold uppercase ring-1 ring-inset", SEVERITY_TONE[f.severity])}>{f.severity}</span>
        <span className="text-sm font-semibold text-ink-900">{f.title}</span>
        <span className={clsx("ml-auto rounded-md px-2 py-0.5 text-[11px] font-bold ring-1 ring-inset", STATUS_TONE[f.status])}>
          {STATUS_LABEL[f.status]}
        </span>
        {onSetStatus && (
          <label className="text-[11px] text-ink-500">
            <span className="sr-only">Change status of {f.title}</span>
            <select
              className="rounded-md border border-ink-200 bg-white px-1.5 py-0.5 text-[11px] text-ink-700"
              value={next ?? f.status}
              disabled={busy}
              onChange={(e) => {
                const s = e.target.value as FindingStatus
                setError(null)
                setNext(s === f.status ? null : s)
              }}
            >
              {ORDER.map((s) => <option key={s} value={s}>{STATUS_LABEL[s]}</option>)}
            </select>
          </label>
        )}
      </div>
      {f.summary && <p className="mt-1 text-sm text-ink-600">{f.summary}</p>}
      {isActive(f.status) && f.proposed_fix && <p className="mt-1 text-sm text-ink-800"><span className="font-semibold">Proposed:</span> {f.proposed_fix}</p>}
      {f.fixed_note && (
        <p className={clsx("mt-1 text-sm", f.status === "dismissed" ? "text-ink-500" : "text-success-700")}>
          <span className="font-semibold">{f.status === "dismissed" ? "Why not:" : f.status === "verified" ? "Verified:" : "Done:"}</span> {f.fixed_note}
        </p>
      )}
      {next && (
        <div className="mt-2 rounded-lg border border-ink-200 bg-white p-3">
          <p className="text-xs font-semibold text-ink-700">Move to {STATUS_LABEL[next]}</p>
          {prompt && (
            <textarea
              className="mt-1.5 w-full rounded-md border border-ink-200 px-2 py-1.5 text-sm"
              rows={2}
              maxLength={2000}
              placeholder={prompt}
              aria-label={prompt}
              value={note}
              onChange={(e) => setNote(e.target.value)}
            />
          )}
          {error && <p className="mt-1 text-xs text-danger-700" role="alert">{error}</p>}
          <div className="mt-2 flex gap-2">
            <button type="button" className="rounded-md bg-brand-600 px-3 py-1 text-xs font-semibold text-white disabled:opacity-50" disabled={busy} onClick={save}>
              {busy ? "Saving…" : "Save"}
            </button>
            <button type="button" className="rounded-md px-3 py-1 text-xs text-ink-600" disabled={busy} onClick={() => { setNext(null); setNote(""); setError(null) }}>
              Cancel
            </button>
          </div>
        </div>
      )}
      <p className="mt-1 text-[11px] text-ink-400">
        {f.window_start} → {f.window_end} · {f.source === "digest" ? "weekly digest" : "/idea-paycraft-analytics"}
        {f.status_changed_at && !isActive(f.status) ? ` · ${STATUS_LABEL[f.status].toLowerCase()} ${f.status_changed_at.slice(0, 10)}` : ""}
      </p>
    </li>
  )
}
