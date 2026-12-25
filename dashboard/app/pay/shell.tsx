import type { ReactNode } from "react"

/** The one frame every small payment page uses: a centred card with the product or app name above it. */
export function PayShell({ label, children, embedded }: { label?: string | null; children: ReactNode; embedded?: boolean }) {
  // Inside the checkout page the pay step replaces the form in place: no frame of its own.
  if (embedded) return <div>{children}</div>
  return (
    <main className="flex min-h-screen flex-col items-center justify-center bg-ink-50 px-4 py-10">
      <div className="w-full max-w-md">
        {label ? <p className="mb-3 px-1 text-sm font-medium text-ink-600">{label}</p> : null}
        <div className="rounded-2xl border border-ink-200 bg-white p-6 shadow-sm sm:p-8">{children}</div>
        <p className="mt-4 px-1 text-center text-xs text-ink-400">Secure checkout by PayCraft</p>
      </div>
    </main>
  )
}

export const payButton =
  "block w-full rounded-lg bg-ink-900 px-5 py-3 text-center text-base font-semibold text-white transition-opacity hover:opacity-90 focus:outline-none focus-visible:ring-2 focus-visible:ring-ink-900 focus-visible:ring-offset-2"
export const payButtonQuiet =
  "block w-full rounded-lg border border-ink-300 bg-white px-5 py-3 text-center text-base font-semibold text-ink-900 transition-colors hover:bg-ink-50 focus:outline-none focus-visible:ring-2 focus-visible:ring-ink-900 focus-visible:ring-offset-2"
export const payInput =
  "mt-2 block w-full rounded-lg border border-ink-300 px-4 py-3 text-base text-ink-900 placeholder:text-ink-400 focus:border-ink-900 focus:outline-none focus:ring-2 focus:ring-ink-900/15"
