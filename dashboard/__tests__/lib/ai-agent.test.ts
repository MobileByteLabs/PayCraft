/**
 * PayCraft AI agent (lib/ai/agent.ts): every model call is ONE call to the MBS AI router (AGENTS binding), which
 * picks the lane and does all fallback itself. Reads run; writes only ever become proposals; tools that return
 * buyers' personal data are never offered.
 */

process.env.NEXT_PUBLIC_SUPABASE_URL = "https://example.supabase.co"
process.env.SUPABASE_SERVICE_ROLE_KEY = "service-role-test-value"

import { agentTools, runAgent, STEP_SCHEMA, type AgentDeps, type RouterResult, type RouterTask } from "@/lib/ai/agent"

const ctx = { appName: "Reels", mode: "live" as const, today: "2026-11-30" }
const history = [{ role: "user" as const, content: "why are payments failing?" }]

const ok = (object: unknown, lane = "anthropic/key-1", model = "claude-sonnet-5-5"): RouterResult =>
  ({ ok: true, output: { object }, lane, model, costUsd: 0.01 })
const calls = (...c: [string, Record<string, unknown>][]) =>
  ok({ tool_calls: c.map(([name, a]) => ({ name, arguments_json: JSON.stringify(a) })), answer: "" })
const answer = (text: string, lane?: string, model?: string) => ok({ tool_calls: [], answer: text }, lane, model)
const noCredit: RouterResult = { ok: false, reason: "all-failed", message: "credit balance too low" }

function deps(results: (RouterResult | Error)[], over: Partial<AgentDeps> = {}) {
  const tasks: RouterTask[] = []
  const ran: [string, Record<string, unknown>][] = []
  let i = 0
  let id = 0
  const d: AgentDeps = {
    router: {
      run: async (t) => {
        tasks.push(t)
        const r = results[i++]
        if (r instanceof Error) throw r
        return r
      },
    },
    callTool: async (name, args) => {
      ran.push([name, args])
      return { ok: true, body: { failed: 3 } }
    },
    newId: () => `id${++id}`,
    ...over,
  }
  return { d, tasks, ran }
}

describe("agent tools", () => {
  it("never offers personal-data tools or provider credentials, and takes no tenant_id", () => {
    const names = agentTools().map((t) => t.name)
    for (const hidden of ["paycraft_subscribers", "paycraft_entitlements", "paycraft_audit", "paycraft_attach_provider", "paycraft_create_app"]) {
      expect(names).not.toContain(hidden)
    }
    expect(names).toEqual(expect.arrayContaining(["paycraft_payment_health", "paycraft_save_finding", "paycraft_sync_run"]))
    for (const t of agentTools()) expect(Object.keys((t.inputSchema.properties as object) ?? {})).not.toContain("tenant_id")
  })
})

describe("step schema", () => {
  // A lane with strict structured output rejected the step as bad-input without these (live 2026-11-30).
  it("is strict-mode compatible: every object is closed and requires all its properties", () => {
    const walk = (s: Record<string, unknown>) => {
      if (s.type === "object") {
        expect(s.additionalProperties).toBe(false)
        expect([...(s.required as string[])].sort()).toEqual(Object.keys(s.properties as object).sort())
        for (const p of Object.values(s.properties as Record<string, Record<string, unknown>>)) walk(p)
      }
      if (s.type === "array") walk(s.items as Record<string, unknown>)
    }
    walk(STEP_SCHEMA)
  })
})

describe("runAgent", () => {
  it("asks the router's paid lanes first, runs the read tools the model asks for, then answers", async () => {
    const { d, tasks, ran } = deps([calls(["paycraft_payment_health", { mode: "live" }]), answer("3 failed.")])
    const r = await runAgent(history, ctx, d)
    expect(r).toMatchObject({ ok: true, text: "3 failed.", model: "anthropic/key-1 · claude-sonnet-5-5", tools: [{ name: "paycraft_payment_health", ok: true }] })
    expect(ran).toEqual([["paycraft_payment_health", { mode: "live" }]])
    // best quality preferred, no model named; tier "fast" is the floor, so the router can fall back as far as Workers AI
    expect(tasks[0]).toMatchObject({ kind: "text.json", app: "paycraft", tier: "fast", preferTier: "best", value: "member-paid", privacy: "no-training", maxCostUsd: 0.3 })
    expect(JSON.stringify(tasks[0])).not.toMatch(/"(preferModel|model|sticky)"/)
    expect(tasks[1].messages.at(-1)!.content).toMatch(/^Tool results:\npaycraft_payment_health: /)
    expect(new Set(tasks.map((t) => t.jobKey)).size).toBe(2) // the router runs one provider call per jobKey
  })

  it("turns a write into a proposal and never runs it", async () => {
    const { d, ran } = deps([calls(["paycraft_sync_run", { confirm_count: 2 }]), answer("Proposed a sync.")])
    const r = await runAgent(history, ctx, d)
    expect(ran).toEqual([])
    expect(r.proposals).toEqual([{ id: "id2", tool: "paycraft_sync_run", args: { confirm_count: 2 }, summary: "sync run (confirm_count: 2)", status: "pending" }])
  })

  it("makes exactly one router call per step and records whichever lane the router picked, and why", async () => {
    const picked: RouterResult = {
      ...answer("Most leave at checkout.", "workers-ai/binding", "@cf/meta/llama-3.3-70b-instruct-fp8-fast"),
      attempts: [
        { laneId: "anthropic/key-1", model: "claude-opus-5-5", outcome: "failed", trigger: "payment-required" },
        { laneId: "workers-ai/binding", model: "@cf/meta/llama-3.3-70b-instruct-fp8-fast", outcome: "ok" },
      ],
    } as RouterResult
    const { d, tasks } = deps([picked])
    const r = await runAgent(history, ctx, d)
    expect(tasks).toHaveLength(1)
    expect(r).toMatchObject({ ok: true, model: "workers-ai/binding · @cf/meta/llama-3.3-70b-instruct-fp8-fast" })
    expect(r.route).toEqual([["anthropic/key-1 claude-opus-5-5 failed (payment-required)", "workers-ai/binding @cf/meta/llama-3.3-70b-instruct-fp8-fast ok"]])
  })

  it("says it couldn't answer, without retrying, when the router fails or is not bound", async () => {
    const { d, tasks } = deps([noCredit])
    expect(await runAgent(history, ctx, d)).toMatchObject({ ok: false, error: "all-failed: credit balance too low", proposals: [] })
    expect(tasks).toHaveLength(1)
    const { d: thrown } = deps([new Error("binding down")])
    expect(await runAgent(history, ctx, thrown)).toMatchObject({ ok: false, error: "binding down" })
    const { d: unbound } = deps([], { router: undefined })
    expect(await runAgent(history, ctx, unbound)).toMatchObject({ ok: false, error: "AGENTS binding missing" })
  })

  it("drops proposals when the router fails partway through a turn", async () => {
    const { d } = deps([calls(["paycraft_paywall_publish", {}]), noCredit])
    expect(await runAgent(history, ctx, d)).toMatchObject({ ok: false, proposals: [] })
  })

  it("reads a step a lane returned as text, with object arguments", async () => {
    const asText: RouterResult = { ok: true, output: { text: '{"tool_calls":[{"name":"paycraft_attempts","arguments":{"state":"failed"}}],"answer":""}' }, lane: "workers-ai/binding", model: "llama", costUsd: 0 }
    const { d, ran } = deps([asText, answer("ok")])
    await runAgent(history, ctx, d)
    expect(ran).toEqual([["paycraft_attempts", { state: "failed" }]])
  })
})
