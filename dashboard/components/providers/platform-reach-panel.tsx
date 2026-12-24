"use client"

import { useQuery } from "@tanstack/react-query"
import { useDashboard } from "@/components/app-providers"
import { Card, CardBody } from "@/components/ui/card"
import { Badge } from "@/components/ui/badge"
import { QueryError, QueryLoading } from "@/components/providers/query-state"

/**
 * Per-platform REACH — "Android is live and synced; iOS is not registered, here's how to connect it."
 *
 * The visible half of the fix for the "it just says failed" complaint. Reads /api/providers/platform-status
 * (which composes provider readiness + public store-liveness + product sync into one verdict per platform)
 * and renders a row per platform. A platform PayCraft can't reach is shown as a neutral "not registered"
 * step WITH the exact credentials to supply — never a red error. Red is reserved for `needs_attention`
 * (a credential that IS present and WAS rejected), the only genuine failure.
 */

type Reach = "live" | "connected" | "not_registered" | "needs_attention"

interface Requirement { key: string; label: string; where: string; required: boolean }
interface PlatformStatus {
  platform: "android" | "ios" | "web"
  label: string
  reach: Reach
  products: { synced: number; total: number }
  message: string
  next_action: string | null
  requirements: { credentials: Requirement[]; note?: string } | null
  connect_url: string | null
}
interface Report {
  platforms: PlatformStatus[]
  summary: { headline: string }
}

const REACH_BADGE: Record<Reach, { tone: "success" | "warning" | "neutral" | "danger"; label: string }> = {
  live: { tone: "success", label: "Live" },
  connected: { tone: "warning", label: "Connected" },
  not_registered: { tone: "neutral", label: "Not registered" },
  needs_attention: { tone: "danger", label: "Needs attention" },
}

export function PlatformReachPanel() {
  const { tenantId } = useDashboard()
  const query = useQuery({
    queryKey: ["platform-status", tenantId],
    queryFn: async (): Promise<Report> => {
      const res = await fetch("/api/providers/platform-status")
      if (!res.ok) throw new Error(`platform-status ${res.status}`)
      return res.json()
    },
  })

  if (query.isPending) return <QueryLoading label="Checking which platforms are reachable…" />
  if (query.isError) return <QueryError what="platform reach" error={query.error as Error} onRetry={() => query.refetch()} />

  const report = query.data
  if (!report || report.platforms.length === 0) return null

  return (
    <section className="mb-6">
      <div className="flex items-baseline justify-between mb-2">
        <h2 className="text-sm font-semibold text-ink-800">Platform reach</h2>
        <p className="text-xs text-ink-500">{report.summary.headline}</p>
      </div>
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
        {report.platforms.map((p) => {
          const badge = REACH_BADGE[p.reach]
          return (
            <Card key={p.platform}>
              <CardBody>
                <div className="flex items-center justify-between gap-2">
                  <span className="font-semibold text-ink-800">{p.label}</span>
                  <Badge tone={badge.tone} dot>{badge.label}</Badge>
                </div>
                <p className="mt-1.5 text-xs text-ink-500">{p.message}</p>
                {p.products.total > 0 && (
                  <p className="mt-1 text-[11px] text-ink-400 tabular-nums">
                    {p.products.synced}/{p.products.total} product(s) synced
                  </p>
                )}

                {/* not_registered: the connect flow — the exact credentials, never a "failed" message. */}
                {p.reach === "not_registered" && p.requirements && (
                  <div className="mt-2.5 rounded-md bg-ink-50 border border-ink-200 px-2.5 py-2 text-[11px] leading-snug text-ink-700 space-y-1.5">
                    <p className="font-semibold text-ink-800">To connect, provide:</p>
                    <ul className="list-disc pl-4 space-y-1">
                      {p.requirements.credentials.map((c) => (
                        <li key={c.key}>
                          <span className={c.required ? "font-semibold" : ""}>{c.label}</span>
                          {!c.required && <span className="text-ink-400"> (optional)</span>}
                          <span className="block text-ink-500">{c.where}</span>
                        </li>
                      ))}
                    </ul>
                    {p.requirements.note && <p className="text-ink-500 italic">{p.requirements.note}</p>}
                    {p.connect_url && (
                      <a href={p.connect_url} className="inline-block font-semibold text-brand-600 underline underline-offset-2 hover:no-underline">
                        Connect {p.label} →
                      </a>
                    )}
                  </div>
                )}

                {/* connected / needs_attention: the one next step, tone already set by the badge. */}
                {p.reach !== "not_registered" && p.reach !== "live" && p.next_action && (
                  <div className={`mt-2.5 rounded-md px-2.5 py-2 text-[11px] leading-snug ${p.reach === "needs_attention" ? "bg-danger-50 border border-danger-200 text-danger-800" : "bg-warning-50 border border-warning-200 text-warning-900"}`}>
                    <p>{p.next_action}</p>
                    {p.connect_url && (
                      <a href={p.connect_url} className="mt-1 inline-block font-semibold underline underline-offset-2 hover:no-underline">
                        Open {p.label} setup →
                      </a>
                    )}
                  </div>
                )}
              </CardBody>
            </Card>
          )
        })}
      </div>
    </section>
  )
}
