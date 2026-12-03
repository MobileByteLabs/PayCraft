import { NextResponse } from "next/server"
import { createClient } from "@/lib/supabase-server"
import { requireTenant } from "@/lib/tenant"

export const dynamic = "force-dynamic"

type Ctx = { params: Promise<{ id: string }> }

/** GET — one of the member's chats with its messages. RLS returns nothing for anyone else's. */
export async function GET(_req: Request, { params }: Ctx) {
  const { id } = await params
  const { tenant } = await requireTenant()
  const sb = createClient()
  const { data: conv } = await sb.from("ai_conversations").select("id, title").eq("id", id).eq("tenant_id", tenant.id).maybeSingle()
  if (!conv) return NextResponse.json({ error: "conversation not found" }, { status: 404 })
  const { data, error } = await sb
    .from("ai_messages")
    .select("id, role, content, model, proposals, created_at")
    .eq("conversation_id", id)
    .order("created_at", { ascending: true })
  if (error) return NextResponse.json({ error: "could not load messages" }, { status: 500 })
  return NextResponse.json({ conversation: conv, messages: data ?? [] })
}

/** DELETE — removes the chat and its messages (RLS: own chats only). */
export async function DELETE(_req: Request, { params }: Ctx) {
  const { id } = await params
  const { tenant } = await requireTenant()
  const { error, count } = await createClient()
    .from("ai_conversations")
    .delete({ count: "exact" })
    .eq("id", id)
    .eq("tenant_id", tenant.id)
  if (error) return NextResponse.json({ error: "could not delete" }, { status: 500 })
  if (!count) return NextResponse.json({ error: "conversation not found" }, { status: 404 })
  return NextResponse.json({ ok: true })
}
