"use client"

import { useQuery } from "@tanstack/react-query"
import { useDashboard } from "@/components/app-providers"
import { Card, CardBody, StatCard } from "@/components/ui/card"
import { QueryError, QueryLoading, unwrap } from "@/components/providers/query-state"

/**
 * Revenue & retention — the metrics RevenueCat ships that PayCraft had the data for but never surfaced:
 * trial→paid conversion, refund rate, failed-renewal recovery, and MRR. Backed by tenant_revenue_metrics
 * (migration 249) via the dashboard session (same RPC the paycraft_revenue MCP tool reads over the API).
 *
 * Honest labelling throughout: MRR is a current snapshot shown PER CURRENCY (never summed), trial
 * conversion is cohort-based, and a metric with no data reads "—", not a fake 0%.
 */
interface Metrics {
  mrr: { by_currency: { currency: string; mrr_cents: number; active_subscribers: number }[] }
  trial: { started: number; converted: number; conversion_rate: number | null }
  refunds: { refunded: number; paid_cohort: number; refund_rate: number | null }
  recovery: { opened: number; resolved: number; recovered: number; recovery_rate: number | null }
}

const pct = (r: number | null) => (r == null ? "—" : `${(r * 100).toFixed(1)}%`)
const money = (cents: number, currency: string) =>
  new Intl.NumberFormat(undefined, { style: "currency", currency }).format(cents / 100)

const DAYS = 30

export function RevenueMetricsPanel() {
  const { tenantId, supabase } = useDashboard()
  const query = useQuery({
    queryKey: ["revenue-metrics", tenantId, DAYS],
    queryFn: async (): Promise<Metrics> => {
      const until = new Date()
      const since = new Date(until.getTime() - DAYS * 24 * 60 * 60 * 1000)
      const res = await supabase.rpc("tenant_revenue_metrics", {
        p_tenant_id: tenantId,
        p_since: since.toISOString(),
        p_until: until.toISOString(),
      })
      return unwrap(res) as Metrics
    },
  })

  if (query.isPending) return <QueryLoading label="Loading revenue & retention…" />
  if (query.isError) return <QueryError what="revenue metrics" error={query.error as Error} onRetry={() => query.refetch()} />

  const m = query.data
  if (!m) return null
  const currencies = m.mrr?.by_currency ?? []

  return (
    <section className="mb-6">
      <div className="flex items-baseline justify-between mb-2">
        <h2 className="text-sm font-semibold text-ink-800">Revenue &amp; retention</h2>
        <p className="text-xs text-ink-500">Last {DAYS} days · MRR is a current snapshot</p>
      </div>
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <StatCard
          label="Trial → paid"
          value={pct(m.trial.conversion_rate)}
          helper={`${m.trial.converted} of ${m.trial.started} trials started (${DAYS}d)`}
        />
        <StatCard
          label="Refund rate"
          value={pct(m.refunds.refund_rate)}
          helper={`${m.refunds.refunded} of ${m.refunds.paid_cohort} paid (${DAYS}d)`}
        />
        <StatCard
          label="Dunning recovery"
          value={pct(m.recovery.recovery_rate)}
          helper={`${m.recovery.recovered} of ${m.recovery.resolved} resolved · ${m.recovery.opened} opened`}
        />
        <Card>
          <CardBody>
            <p className="text-xs font-medium text-ink-500">MRR (snapshot)</p>
            {currencies.length === 0 ? (
              <p className="mt-1 text-2xl font-extrabold tabular-nums text-ink-900">—</p>
            ) : (
              <ul className="mt-1 space-y-0.5">
                {currencies.map((c) => (
                  <li key={c.currency} className="flex items-baseline justify-between gap-2">
                    <span className="text-lg font-extrabold tabular-nums text-ink-900">{money(c.mrr_cents, c.currency)}</span>
                    <span className="text-[11px] text-ink-400">{c.active_subscribers} active</span>
                  </li>
                ))}
              </ul>
            )}
          </CardBody>
        </Card>
      </div>
    </section>
  )
}
