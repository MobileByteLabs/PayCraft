"use client"

import { useQuery } from "@tanstack/react-query"
import Link from "next/link"
import { Check, ArrowRight } from "lucide-react"
import { useDashboard } from "@/components/app-providers"

interface Step {
  key: string
  label: string
  done: boolean
  href: string
  detail: string | null
}
interface GoLive {
  app_name: string | null
  live: boolean
  provider_live: boolean
  steps: Step[]
}

/**
 * The go-live checklist (M10). Guides the active app from "onboarded" to "can take a payment" using
 * the aggregated /api/go-live signals. Renders NOTHING while loading, on error, or once the app is
 * live — it exists only to turn the post-onboarding dead end into a next step, never to add noise to
 * a working account.
 */
export function GoLiveChecklist() {
  const { tenantId } = useDashboard()
  const q = useQuery({
    queryKey: ["go-live", tenantId],
    queryFn: async (): Promise<GoLive> => {
      const res = await fetch("/api/go-live")
      if (!res.ok) throw new Error("go-live")
      return res.json()
    },
  })

  if (!q.data || q.data.live) return null
  const { app_name, steps } = q.data
  const done = steps.filter((s) => s.done).length

  return (
    <section className="mb-10">
      <div className="rounded-xl border border-brand-200 bg-brand-50/40 overflow-hidden">
        <div className="px-6 py-4 flex items-center justify-between border-b border-brand-100">
          <div>
            <h3 className="text-sm font-bold text-ink-900">
              Finish setting up{app_name ? ` ${app_name}` : ""} to go live
            </h3>
            <p className="text-[12px] text-ink-500 mt-0.5">
              A buyer can&apos;t be charged until these are done.
            </p>
          </div>
          <span className="text-[12px] font-bold text-brand-700 tabular-nums whitespace-nowrap">
            {done} of {steps.length}
          </span>
        </div>
        <ol className="divide-y divide-brand-100">
          {steps.map((s) => (
            <li key={s.key}>
              {s.done ? (
                <div className="flex items-center gap-3 px-6 py-3">
                  <span className="w-5 h-5 rounded-full bg-success-500 flex items-center justify-center flex-shrink-0">
                    <Check className="w-3 h-3 text-white" strokeWidth={3} />
                  </span>
                  <span className="text-[13px] text-ink-400 line-through">{s.label}</span>
                </div>
              ) : (
                <Link
                  href={s.href}
                  className="flex items-center gap-3 px-6 py-3 group hover:bg-brand-50 transition-colors"
                >
                  <span className="w-5 h-5 rounded-full border-2 border-brand-300 flex-shrink-0" />
                  <span className="flex-1 min-w-0">
                    <span className="text-[13px] font-semibold text-ink-900">{s.label}</span>
                    {s.detail && <span className="block text-[12px] text-ink-500 mt-0.5">{s.detail}</span>}
                  </span>
                  <ArrowRight className="w-4 h-4 text-brand-500 group-hover:translate-x-0.5 transition-transform flex-shrink-0" strokeWidth={2} />
                </Link>
              )}
            </li>
          ))}
        </ol>
      </div>
    </section>
  )
}
