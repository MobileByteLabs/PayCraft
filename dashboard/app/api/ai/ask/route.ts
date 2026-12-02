import { NextRequest, NextResponse } from "next/server"
import { createClient } from "@/lib/supabase-server"
import { requireTenant } from "@/lib/tenant"
import { getMode } from "@/lib/mode"
import { runAgent, type AgentDeps, type ChatTurn } from "@/lib/ai/agent"
import { dropKey, mintKey, READ_SCOPES, runToolWithKey, type TurnKey } from "@/lib/ai/chat-runtime"
import { chatDb, ownConversation } from "@/lib/ai/chat-store"
import { knob, ready as knobsReady } from "@/lib/rconfig"

export const dynamic = "force-dynamic"

/**
 * PayCraft AI — one chat turn.
 *
 * POST { conversation_id?, message } → { conversation_id, message }
 *
 * Answered through the MBS AI router, which picks the model and falls back across providers (lib/ai/agent.ts),
 * reading the signed-in member's current app through the paycraft_* tools. Both turns are saved to the member's own
 * conversation (migration 231); a write the assistant suggests is saved as a pending proposal that only
 * /api/ai/confirm applies.
 */
export async function POST(req: NextRequest) {
  await knobsReady() // the chat limits are rconfig knobs; a failed load serves the defaults
  const { tenant, userId } = await requireTenant()
  const supabase = createClient()
  const db = chatDb()

  const body = await req.json().catch(() => ({}))
  const text = typeof body?.message === "string" ? body.message.trim() : ""
  if (!text) return NextResponse.json({ error: "a message is required" }, { status: 400 })
  const maxChars = knob("ai_chat_max_message_chars")
  if (text.length > maxChars) return NextResponse.json({ error: `message is too long (${maxChars.toLocaleString("en-US")} characters at most)` }, { status: 400 })

  let conversationId: string | null = typeof body?.conversation_id === "string" ? body.conversation_id : null
  if (conversationId) {
    if (!(await ownConversation(db, conversationId, userId, tenant.id))) {
      return NextResponse.json({ error: "conversation not found" }, { status: 404 })
    }
  } else {
    const { data, error } = await db
      .from("ai_conversations")
      .insert({ tenant_id: tenant.id, user_id: userId, title: text.replace(/\s+/g, " ").slice(0, 80) })
      .select("id")
      .single()
    if (error || !data) return NextResponse.json({ error: "could not start a conversation" }, { status: 500 })
    conversationId = data.id
  }

  const { data: earlier } = await db
    .from("ai_messages")
    .select("role, content")
    .eq("conversation_id", conversationId)
    .order("created_at", { ascending: false })
    .limit(knob("ai_chat_history_messages"))
  const history: ChatTurn[] = [...((earlier ?? []) as ChatTurn[]).reverse(), { role: "user", content: text }]

  const { error: userErr } = await db.from("ai_messages").insert({ conversation_id: conversationId, role: "user", content: text })
  if (userErr) return NextResponse.json({ error: "could not save your message" }, { status: 500 })

  const mode = await getMode()
  const origin = new URL(req.url).origin
  let key: TurnKey | null = null
  const deps: AgentDeps = {
    router: await aiRouter(),
    callTool: async (name, args) => {
      key ??= await mintKey(supabase, tenant.id, READ_SCOPES, knob("ai_chat_key_ttl_min"))
      return runToolWithKey(name, args, tenant.id, key.key, origin)
    },
  }

  let result
  try {
    result = await runAgent(history, { appName: tenant.name, mode, today: new Date().toISOString().slice(0, 10) }, deps)
  } catch (e) {
    return NextResponse.json({ error: e instanceof Error ? e.message : "Could not answer right now." }, { status: 500 })
  } finally {
    await dropKey(key)
  }
  if (!result.ok) console.error("[ai/ask] router could not answer:", result.error)

  const { data: saved, error: saveErr } = await db
    .from("ai_messages")
    .insert({
      conversation_id: conversationId,
      role: "assistant",
      content: result.text.slice(0, 40000),
      model: result.model,
      tools: result.tools,
      proposals: result.proposals,
    })
    .select("id, role, content, model, proposals, created_at")
    .single()
  if (saveErr || !saved) return NextResponse.json({ error: "could not save the answer" }, { status: 500 })
  await db.from("ai_conversations").update({ updated_at: new Date().toISOString() }).eq("id", conversationId)

  await supabase
    .rpc("audit_log_emit", {
      p_tenant_id: tenant.id,
      p_actor_user_id: userId,
      p_actor_type: "user",
      p_action: "paycraft_ai.ask",
      p_resource: `ai_conversations:id=${conversationId}`,
      p_after: { ok: result.ok, ...(result.error ? { error: result.error.slice(0, 500) } : {}), route: result.route, model: result.model, cost_usd: result.costUsd, tools: result.tools.length, proposals: result.proposals.length },
    })
    .then(undefined, () => {})

  return NextResponse.json({ conversation_id: conversationId, message: saved })
}

/** The MBS AI router (`AGENTS` Service Binding to mbs-ai-agents); absent under `next dev` and in tests. */
async function aiRouter(): Promise<AgentDeps["router"]> {
  try {
    const { getCloudflareContext } = await import("@opennextjs/cloudflare")
    return (getCloudflareContext().env as { AGENTS?: AgentDeps["router"] }).AGENTS
  } catch {
    return undefined
  }
}
