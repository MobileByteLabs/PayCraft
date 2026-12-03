import { NextResponse } from "next/server"
import { createClient } from "@/lib/supabase-server"
import { requireTenant } from "@/lib/tenant"

export const dynamic = "force-dynamic"

/** GET — the signed-in member's PayCraft AI chats in the current app, newest first. RLS keeps it to their own. */
export async function GET() {
  const { tenant, userId } = await requireTenant()
  const { data, error } = await createClient()
    .from("ai_conversations")
    .select("id, title, updated_at")
    .eq("tenant_id", tenant.id)
    .eq("user_id", userId)
    .order("updated_at", { ascending: false })
    .limit(50)
  if (error) return NextResponse.json({ error: "could not load chats" }, { status: 500 })
  return NextResponse.json({ data: data ?? [] })
}
