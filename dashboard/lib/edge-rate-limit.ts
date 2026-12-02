// dashboard/lib/edge-rate-limit.ts
// Phase 4 of paycraft-v2-production-readiness — per-IP token-bucket rate
// limiter that runs in Next.js middleware (Vercel edge runtime).
//
// Why edge-local + not Supabase: the Postgres-backed rate_limit_check RPC
// requires a Supabase client + service_role key, which the edge runtime
// cannot safely hold. So we run an in-process bucket per Vercel region.
// That is acceptable for "shed abusive bursts before they hit our app code"
// — the authoritative tenant-bound rate-limit still runs server-side via
// supabase/functions/_shared/rate-limit.ts (webhook handlers + Edge Functions).
//
// Bucket: per-IP, 60 requests / 60 seconds (1 req/sec sustained, 60-burst).
// Sliding window via timestamp pruning to keep memory bounded.

import { knob } from "@/lib/rconfig"

// Window and ceiling are rconfig knobs (dash_ratelimit_*); read per call.
const WINDOW_MS = () => knob("dash_ratelimit_window_ms")
const MAX_REQUESTS = () => knob("dash_ratelimit_max_requests")

const buckets = new Map<string, number[]>()

export interface EdgeRateLimitOutcome {
  ok: boolean
  remaining: number
  resetAt: number // epoch seconds
}

export function checkEdgeRateLimit(ip: string): EdgeRateLimitOutcome {
  const now = Date.now()
  const WINDOW = WINDOW_MS()
  const MAX = MAX_REQUESTS()
  const windowStart = now - WINDOW

  const recent = (buckets.get(ip) ?? []).filter((ts) => ts > windowStart)

  if (recent.length >= MAX) {
    const resetAt = Math.ceil((recent[0] + WINDOW) / 1000)
    buckets.set(ip, recent)
    return { ok: false, remaining: 0, resetAt }
  }

  recent.push(now)
  buckets.set(ip, recent)

  return {
    ok: true,
    remaining: MAX - recent.length,
    resetAt: Math.ceil((now + WINDOW) / 1000),
  }
}

export function rateLimitHeaders(outcome: EdgeRateLimitOutcome): Record<string, string> {
  return {
    "X-RateLimit-Limit": String(MAX_REQUESTS()),
    "X-RateLimit-Remaining": String(outcome.remaining),
    "X-RateLimit-Reset": String(outcome.resetAt),
  }
}

export function extractIp(headers: Headers): string {
  return (
    headers.get("cf-connecting-ip") ??
    headers.get("x-forwarded-for")?.split(",")[0]?.trim() ??
    headers.get("x-real-ip") ??
    "unknown"
  )
}
