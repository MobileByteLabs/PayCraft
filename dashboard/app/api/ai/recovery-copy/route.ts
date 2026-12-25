import { NextRequest, NextResponse } from "next/server"
import type { Router, RouterTask } from "@/lib/ai/agent"

export const dynamic = "force-dynamic"

/**
 * POST /api/ai/recovery-copy — the ONE AI step of web abandon recovery (paycraft-web-abandon-recovery, T3).
 *
 * Called server-to-server by the attempt-recover edge function (Bearer RECOVERY_AI_SECRET), which owns the DB,
 * the offer and the email; this route ONLY turns sanitized facts into a short, honest win-back message through
 * the MBS AI router (the router lives here as the `AGENTS` Service Binding — edge functions can't reach it).
 * No model key, no model name, no fallback here: the router picks the lane and falls back. A refusal / over
 * budget / missing binding → 200 { copy: null }, so the edge uses its deterministic fallback copy and the buyer
 * is still recovered. The facts carry NO PII (the edge strips it) and nothing is stored here.
 *
 * Body: { facts: {...}, budgetUsd }  →  200 { copy: { subject, body, cta_label } | null }  ·  401
 */

const SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["subject", "body", "cta_label"],
  properties: {
    subject: { type: "string", description: "email subject, ≤ 80 chars, specific to the plan" },
    body: { type: "string", description: "2–3 warm, honest sentences; no fabricated urgency or false claims" },
    cta_label: { type: "string", description: "the button text, e.g. 'Complete my upgrade'" },
  },
} as const

const SYSTEM =
  "You write one short win-back email for a shopper who started but didn't finish buying a subscription on a website. " +
  "Be warm, specific and honest. Acknowledge they left, restate the plan's value in one line, mention the saved discount " +
  "only if one is given, and invite them back. NEVER invent scarcity, deadlines, testimonials or facts not in the input. " +
  "No placeholders. Return subject, body (2–3 sentences) and cta_label."

async function aiRouter(): Promise<Router | undefined> {
  try {
    const { getCloudflareContext } = await import("@opennextjs/cloudflare")
    return (getCloudflareContext().env as { AGENTS?: Router }).AGENTS
  } catch {
    return undefined
  }
}

export async function POST(req: NextRequest) {
  const secret = process.env.RECOVERY_AI_SECRET
  const auth = (req.headers.get("authorization") ?? "").replace(/^Bearer\s+/i, "")
  if (!secret || auth !== secret) return NextResponse.json({ error: "unauthorized" }, { status: 401 })

  const body = await req.json().catch(() => ({}))
  const facts = body?.facts
  const budgetUsd = Number(body?.budgetUsd) || 0.05
  if (!facts || typeof facts !== "object") return NextResponse.json({ copy: null })

  const router = await aiRouter()
  if (!router) return NextResponse.json({ copy: null }) // no binding (next dev / unbound) → edge fallback

  const task: RouterTask = {
    kind: "text.json",
    app: "paycraft",
    jobKey: `paycraft-recovery-${crypto.randomUUID()}`,
    tier: "fast",
    preferTier: "best",
    system: SYSTEM,
    messages: [{ role: "user", content: JSON.stringify(facts) }],
    schema: SCHEMA as unknown as Record<string, unknown>,
    maxOutputTokens: 500,
    maxCostUsd: budgetUsd,
    deadlineMs: 30_000,
    privacy: "no-training",
    value: "member-paid",
  }

  try {
    const r = await router.run(task)
    if (!r.ok) return NextResponse.json({ copy: null }) // refusal / over budget → edge fallback
    const o = (r.output.object ?? (r.output.text ? JSON.parse(r.output.text) : null)) as
      | { subject?: unknown; body?: unknown; cta_label?: unknown }
      | null
    const subject = typeof o?.subject === "string" ? o.subject.trim() : ""
    const bodyText = typeof o?.body === "string" ? o.body.trim() : ""
    const cta = typeof o?.cta_label === "string" ? o.cta_label.trim() : ""
    if (!subject || !bodyText || !cta) return NextResponse.json({ copy: null })
    return NextResponse.json({ copy: { subject, body: bodyText, cta_label: cta } })
  } catch {
    return NextResponse.json({ copy: null })
  }
}
