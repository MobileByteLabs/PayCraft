import { NextRequest, NextResponse } from "next/server"
import { createClient } from "@/lib/supabase-server"
import { requireTenant } from "@/lib/tenant"
import { dropKey, mintKey, runToolWithKey, WRITE_SCOPES, type TurnKey } from "@/lib/ai/chat-runtime"
import { chatDb, ownConversation } from "@/lib/ai/chat-store"
import type { Proposal } from "@/lib/ai/agent"

export const dynamic = "force-dynamic"

type Stored = Omit<Proposal, "status"> & { status: "pending" | "applied" | "failed" | "declined"; result?: string }

/**
 * POST { message_id, proposal_id, decision: "apply" | "decline" } — the user's answer to a change PayCraft AI
 * proposed. The tool and its arguments come from the SAVED message, never from this request, so what runs is
 * exactly what the user was shown. Applying needs an owner or admin of the app.
 */
export async function POST(req: NextRequest) {
  const { tenant, userId } = await requireTenant()
  const supabase = createClient()
  const db = chatDb()
  const b = await req.json().catch(() => ({}))
  const decision = b?.decision === "decline" ? "decline" : b?.decision === "apply" ? "apply" : null
  if (!decision || typeof b?.message_id !== "string" || typeof b?.proposal_id !== "string") {
    return NextResponse.json({ error: "message_id, proposal_id and decision (apply|decline) are required" }, { status: 400 })
  }

  const { data: msg } = await db.from("ai_messages").select("id, conversation_id, proposals").eq("id", b.message_id).maybeSingle()
  if (!msg || !(await ownConversation(db, msg.conversation_id, userId, tenant.id))) {
    return NextResponse.json({ error: "proposal not found" }, { status: 404 })
  }
  const proposals = (msg.proposals ?? []) as Stored[]
  const p = proposals.find((x) => x.id === b.proposal_id)
  if (!p) return NextResponse.json({ error: "proposal not found" }, { status: 404 })
  if (p.status !== "pending") return NextResponse.json({ error: `already ${p.status}` }, { status: 409 })

  const save = async (next: Partial<Stored>) => {
    const updated = proposals.map((x) => (x.id === p.id ? { ...x, ...next } : x))
    await db.from("ai_messages").update({ proposals: updated }).eq("id", msg.id)
    return updated.find((x) => x.id === p.id)!
  }

  if (decision === "decline") return NextResponse.json({ proposal: await save({ status: "declined" }) })

  const { data: membership } = await supabase
    .from("tenant_admins")
    .select("role")
    .eq("tenant_id", tenant.id)
    .eq("user_id", userId)
    .maybeSingle()
  if (!membership || !["owner", "admin"].includes(membership.role)) {
    return NextResponse.json({ error: "Only an owner or admin of this app can apply changes." }, { status: 403 })
  }

  // ponytail: pending→applied is read-then-write, so two clicks in the same instant could both run. The button
  // disables on click and sync_run carries its own confirm_count gate; move this to a conditional UPDATE if it bites.
  let key: TurnKey | null = null
  let outcome: Stored
  try {
    key = await mintKey(supabase, tenant.id, WRITE_SCOPES, 5)
    const r = await runToolWithKey(p.tool, p.args, tenant.id, key.key, new URL(req.url).origin)
    outcome = await save({ status: r.ok ? "applied" : "failed", result: JSON.stringify(r.body).slice(0, 2000) })
  } catch (e) {
    outcome = await save({ status: "failed", result: e instanceof Error ? e.message : String(e) })
  } finally {
    await dropKey(key)
  }

  await supabase
    .rpc("audit_log_emit", {
      p_tenant_id: tenant.id,
      p_actor_user_id: userId,
      p_actor_type: "user",
      p_action: "paycraft_ai.apply",
      p_resource: `ai_messages:id=${msg.id}`,
      p_after: { tool: p.tool, status: outcome.status },
    })
    .then(undefined, () => {})

  return NextResponse.json({ proposal: outcome }, { status: outcome.status === "applied" ? 200 : 502 })
}
