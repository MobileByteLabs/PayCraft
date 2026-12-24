// PayCraft AI agent — answers a member's question about their app with a model that reads the app's data
// through the paycraft_* MCP tools (lib/mcp-tools.ts), the same handlers an external agent calls.
//
// The model is reached ONLY through the MBS AI router (Worker `mbs-ai-agents`, Service Binding `AGENTS`), which
// owns every provider key and all fallback across lanes — Claude first (paid lanes preferred), Cloudflare Workers AI
// when those cannot answer (workspaces/mbs/reelexport/.../services/ai-agents). PayCraft holds no provider key and
// writes no fallback and names no model: one router call per step, asking for the best quality (`preferTier`) with
// tier "fast" as the floor, so the router picks the model and can fall back as far as free Workers AI.
//
// The router has no native tool calling, so each step is a `text.json` task: the model returns either tool calls
// or the answer. Reads run immediately. Writes never do: a write tool call becomes a PROPOSAL the user confirms
// in the chat (/api/ai/confirm), except saving an audit finding, which only records what was found.
// Tools that return buyers' personal data (subscribers, entitlements) and the audit log are not offered.

import { MCP_TOOLS } from "@/lib/mcp-tools"
import { knob } from "@/lib/rconfig"

// Step count, cost ceiling, deadline, output budget and truncation sizes are rconfig knobs (ai_chat_*, lib/rconfig.ts).
const APP = "paycraft"
// The router drops any model whose ESTIMATED cost is above this, so it must cover a best-tier model on a long audit
// step (Opus: ~60k chars in + 4k tokens out ≈ $0.14) or that tier is skipped without a word.
const MAX_STEP_COST_USD = () => knob("ai_chat_max_step_cost_usd")

/** Read tools the agent calls directly. */
export const READ_TOOLS = [
  "paycraft_readiness", "paycraft_platform_status", "paycraft_tenant", "paycraft_products", "paycraft_product", "paycraft_providers",
  "paycraft_provider_accounts", "paycraft_apps", "paycraft_sync_report", "paycraft_sync_events",
  "paycraft_coupons", "paycraft_paywall", "paycraft_onboarding_state", "paycraft_store_readiness",
  "paycraft_webhooks", "paycraft_attempts", "paycraft_attempt", "paycraft_payment_health", "paycraft_funnel",
  "paycraft_analytics", "paycraft_revenue",
] as const

/** Write tools: the agent may only propose these; the user confirms each one. */
export const WRITE_TOOLS = [
  "paycraft_sync_run", "paycraft_create_product", "paycraft_update_product", "paycraft_set_product_pricing",
  "paycraft_sync_product", "paycraft_retire_product", "paycraft_paywall_apply_template",
  "paycraft_paywall_save_workflow", "paycraft_paywall_update_copy", "paycraft_paywall_publish",
  "paycraft_onboarding_record", "paycraft_set_finding_status",
] as const

const FINDING_SCHEMA = {
  type: "object",
  properties: {
    kind: { type: "string", description: "snake_case id of the issue, e.g. checkout_abandon_high. Same kind = same finding." },
    severity: { type: "string", enum: ["critical", "high", "medium", "low"] },
    title: { type: "string", description: "One line, 200 characters at most, with the key number." },
    summary: { type: "string", description: "What the data shows, with numbers and the window." },
    proposed_fix: { type: "string", description: "What to change to fix it." },
    evidence: { type: "object", description: "The numbers behind it." },
    window_start: { type: "string", description: "YYYY-MM-DD" },
    window_end: { type: "string", description: "YYYY-MM-DD" },
  },
  required: ["kind", "severity", "title", "window_start", "window_end"],
}

/** Agent-only tools over the AI audit (analytics findings), beside the MCP tools. */
export const FINDING_TOOLS = [
  {
    name: "paycraft_findings",
    description: "List the app's AI audit findings and their status (suggested, in_progress, implemented, verified, dismissed).",
    inputSchema: { type: "object", properties: { status: { type: "string", description: "active (default), all, or one status" } } },
  },
  {
    name: "paycraft_save_finding",
    description: "Record an AI audit finding (or refresh one with the same kind). Use after an audit for each real problem the data shows. It appears in the AI audit panel as suggested.",
    inputSchema: FINDING_SCHEMA,
  },
  {
    name: "paycraft_set_finding_status",
    description: "Move a finding along its lifecycle. Needs a note for implemented (what was done), verified (how the data confirms it) and dismissed (why not). The user confirms it first.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string" },
        status: { type: "string", enum: ["suggested", "in_progress", "implemented", "verified", "dismissed"] },
        note: { type: "string" },
      },
      required: ["id", "status"],
    },
  },
]

export type ToolDef = { name: string; description: string; inputSchema: Record<string, unknown> }

/** The tools offered to the model, without the `tenant_id` argument: the chat's app is the only one reachable. */
export function agentTools(): ToolDef[] {
  const allowed = new Set<string>([...READ_TOOLS, ...WRITE_TOOLS])
  const mcp = MCP_TOOLS.filter((t) => allowed.has(t.name)).map((t) => ({
    name: t.name,
    description: t.description,
    inputSchema: withoutTenant(t.inputSchema),
  }))
  return [...mcp, ...FINDING_TOOLS]
}

function withoutTenant(schema: Record<string, unknown>): Record<string, unknown> {
  const props = { ...((schema.properties as Record<string, unknown>) ?? {}) }
  delete props.tenant_id
  const required = ((schema.required as string[]) ?? []).filter((r) => r !== "tenant_id")
  return { ...schema, properties: props, ...(required.length ? { required } : { required: undefined }) }
}

export const isWrite = (name: string) => (WRITE_TOOLS as readonly string[]).includes(name)

export type Proposal = { id: string; tool: string; args: Record<string, unknown>; summary: string; status: "pending" }
export type ChatTurn = { role: "user" | "assistant"; content: string }
export type ToolRun = { ok: boolean; body: unknown }

/** The part of the router's task/result contract this agent uses (services/ai-agents/src/core/task.ts). */
export type RouterTask = {
  kind: "text.json"
  app: string
  jobKey: string
  tier: "fast" | "standard" | "best"
  preferTier?: "fast" | "standard" | "best"
  system: string
  messages: ChatTurn[]
  schema: Record<string, unknown>
  maxOutputTokens: number
  maxCostUsd: number
  deadlineMs: number
  privacy: "no-training"
  value: "low" | "member-paid"
}
export type RouterAttempt = { laneId: string; model: string; outcome: string; trigger?: string }
export type RouterResult =
  | { ok: true; output: { object?: unknown; text?: string }; lane: string; model: string; costUsd: number; attempts?: RouterAttempt[] }
  | { ok: false; reason: string; message: string; attempts?: RouterAttempt[] }
export interface Router {
  run(task: RouterTask): Promise<RouterResult>
}

export interface AgentDeps {
  /** The `AGENTS` Service Binding to mbs-ai-agents; absent under `next dev` and before it is bound. */
  router?: Router
  /** Runs a read tool (or saves a finding) for this chat's app. */
  callTool: (name: string, args: Record<string, unknown>) => Promise<ToolRun>
  newId?: () => string
}

export interface AgentContext {
  appName: string
  mode: "live" | "test"
  today: string
}

export interface AgentAnswer {
  text: string
  /** False when the router could not answer; `text` then says so and `error` is the router's reason. */
  ok: boolean
  error?: string
  /** The router lane and model that wrote the answer, e.g. "anthropic/key-1 · claude-sonnet-5-5". */
  model: string | null
  tools: { name: string; ok: boolean }[]
  proposals: Proposal[]
  costUsd: number
  /** What the router tried, per step — lane, model, outcome, why it moved on — for the audit log. */
  route: string[][]
}

/**
 * What the model returns each step: tool calls to make, or the answer. Strict-mode compatible on purpose — every object
 * closes with additionalProperties:false and requires all its properties — because the router may route the step to a
 * lane with OpenAI-style strict structured output, which rejects anything else as bad input (live 2026-11-30).
 */
export const STEP_SCHEMA = {
  type: "object",
  properties: {
    tool_calls: {
      type: "array",
      description: "Tools to call now, before answering. Empty when you are ready to answer.",
      items: {
        type: "object",
        properties: {
          name: { type: "string" },
          arguments_json: { type: "string", description: "The tool's arguments as a JSON object string, e.g. {\"mode\":\"live\"}." },
        },
        required: ["name", "arguments_json"],
        additionalProperties: false,
      },
    },
    answer: { type: "string", description: "The reply to the user. Empty while tool_calls is non-empty." },
  },
  required: ["tool_calls", "answer"],
  additionalProperties: false,
}

export function systemPrompt(ctx: AgentContext, tools: ToolDef[] = agentTools()): string {
  const catalogue = tools
    .map((t) => `- ${t.name}${isWrite(t.name) ? " [WRITE: becomes a proposal]" : ""}: ${t.description.slice(0, 300)}\n  arguments: ${JSON.stringify(t.inputSchema.properties ?? {})}`)
    .join("\n")
  return [
    `You are PayCraft AI, the assistant inside the PayCraft billing dashboard, working on the app "${ctx.appName}".`,
    `Today is ${ctx.today}. The dashboard is in ${ctx.mode} mode: pass mode "${ctx.mode}" to tools that take one unless the user asks otherwise.`,
    "Answer from the app's real data: call tools, then answer with the numbers they return. Never invent a number. If a tool fails or the data is missing, say so plainly.",
    "When asked for an audit, read payment health, funnel, attempts, analytics, readiness and the existing findings for the period, explain what is wrong and why in plain words, and save each real problem with paycraft_save_finding (one per problem, with the numbers).",
    "Changes are never made by you directly. When a change would help, call the WRITE tool with the exact arguments: it is shown to the user as a proposal they confirm. Say what you proposed and why.",
    "You never see secret keys, webhook secrets or passwords and must not ask for them. Buyers' personal data is not available to you.",
    "Write for a busy app owner: short, concrete, plain language, lead with the answer. Use short lists when it helps.",
    "Reply with JSON only: {\"tool_calls\":[{\"name\":…,\"arguments_json\":\"{…}\"}],\"answer\":\"\"} to call tools, or {\"tool_calls\":[],\"answer\":\"…\"} to answer. Tool results come back in the next user message.",
    "",
    "Tools:",
    catalogue,
  ].join("\n")
}

const truncate = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)}… [truncated ${s.length - n} chars]` : s)

export function summarize(tool: string, args: Record<string, unknown>): string {
  const label = tool.replace(/^paycraft_/, "").replace(/_/g, " ")
  const detail = Object.entries(args)
    .filter(([, v]) => v !== undefined && v !== null && typeof v !== "object")
    .slice(0, 4)
    .map(([k, v]) => `${k}: ${String(v).slice(0, 60)}`)
    .join(", ")
  return detail ? `${label} (${detail})` : label
}

function parseArgs(a: unknown): Record<string, unknown> {
  if (a && typeof a === "object" && !Array.isArray(a)) return a as Record<string, unknown>
  if (typeof a === "string") {
    try {
      const v = JSON.parse(a)
      return v && typeof v === "object" && !Array.isArray(v) ? v : {}
    } catch {
      return {}
    }
  }
  return {}
}

type Step = { calls: { name: string; args: Record<string, unknown> }[]; answer: string }

type RawStep = { tool_calls?: { name?: string; arguments_json?: unknown; arguments?: unknown }[]; answer?: unknown }

function readStep(out: { object?: unknown; text?: string }): Step {
  const o = (out.object ?? (out.text ? parseArgs(out.text) : undefined)) as RawStep | undefined
  const calls = (o?.tool_calls ?? [])
    .map((c) => ({ name: String(c?.name ?? ""), args: parseArgs(c?.arguments_json ?? c?.arguments) }))
    .filter((c) => c.name)
  return { calls, answer: typeof o?.answer === "string" ? o.answer.trim() : "" }
}

/** One step: one router call. The router picks the lane and falls back across lanes itself. */
async function step(router: Router, system: string, messages: ChatTurn[], out: AgentAnswer, newId: () => string): Promise<Step | string> {
  let r: RouterResult
  try {
    r = await router.run({
      kind: "text.json", app: APP, jobKey: `paycraft-ai-${newId()}`, tier: "fast", preferTier: "best",
      // 60 s: a best-tier model may take up to 40 s (2 × its p95), and the router still needs time to fall back after it
      system, messages, schema: STEP_SCHEMA, maxOutputTokens: knob("ai_chat_max_output_tokens"), maxCostUsd: MAX_STEP_COST_USD(), deadlineMs: knob("ai_chat_step_deadline_ms"),
      privacy: "no-training", value: "member-paid",
    })
  } catch (e) {
    return e instanceof Error ? e.message : String(e)
  }
  out.route.push((r.attempts ?? []).map((a) => `${a.laneId} ${a.model} ${a.outcome}${a.trigger ? ` (${a.trigger})` : ""}`))
  if (!r.ok) return `${r.reason}: ${r.message}`
  out.model = `${r.lane} · ${r.model}`
  out.costUsd += r.costUsd ?? 0
  return readStep(r.output)
}

/** Runs one tool call the model asked for: reads execute, writes become proposals. */
async function runTool(name: string, args: Record<string, unknown>, deps: AgentDeps, out: AgentAnswer, newId: () => string): Promise<string> {
  if (isWrite(name)) {
    out.proposals.push({ id: newId(), tool: name, args, summary: summarize(name, args), status: "pending" })
    return "Not executed. Shown to the user as a proposal with a Confirm button; it runs only if they confirm."
  }
  if (!agentTools().some((t) => t.name === name)) {
    out.tools.push({ name, ok: false })
    return `Unknown tool ${name}.`
  }
  try {
    const r = await deps.callTool(name, args)
    out.tools.push({ name, ok: r.ok })
    return `${r.ok ? "" : "(error) "}${truncate(JSON.stringify(r.body), knob("ai_chat_tool_result_chars"))}`
  } catch (e) {
    out.tools.push({ name, ok: false })
    return `(error) ${e instanceof Error ? e.message : String(e)}`
  }
}

export async function runAgent(history: ChatTurn[], ctx: AgentContext, deps: AgentDeps): Promise<AgentAnswer> {
  const newId = deps.newId ?? (() => crypto.randomUUID())
  const out: AgentAnswer = { text: "", ok: true, model: null, tools: [], proposals: [], costUsd: 0, route: [] }
  // A turn the router could not finish proposes nothing: a half-reasoned write is not offered for confirmation.
  const failed = (error: string): AgentAnswer =>
    ({ ...out, ok: false, error, proposals: [], text: "PayCraft AI couldn't answer right now. Please try again in a minute." })
  if (!deps.router) return failed("AGENTS binding missing")

  const system = systemPrompt(ctx)
  const messages: ChatTurn[] = history.slice(-knob("ai_chat_history_messages")).map((m) => ({ role: m.role, content: truncate(m.content, knob("ai_chat_history_message_chars")) }))
  for (let i = 0; i < knob("ai_chat_max_steps"); i++) {
    const s = await step(deps.router, system, messages, out, newId)
    if (typeof s === "string") return failed(s)
    if (s.calls.length === 0) {
      out.text = s.answer || "(no answer)"
      return out
    }
    messages.push({ role: "assistant", content: JSON.stringify({ tool_calls: s.calls.map((c) => ({ name: c.name, arguments_json: JSON.stringify(c.args) })), answer: "" }) })
    const parts: string[] = []
    for (const c of s.calls.slice(0, knob("ai_chat_tool_calls_per_step"))) parts.push(`${c.name}: ${await runTool(c.name, c.args, deps, out, newId)}`)
    messages.push({ role: "user", content: `Tool results:\n${parts.join("\n\n")}\n\nAnswer now, or call more tools if you need them.` })
  }
  out.text = "I ran out of steps before finishing. Ask a narrower question and I'll pick it up from there."
  return out
}
