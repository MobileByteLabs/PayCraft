// Where PayCraft AI chats are kept (migration 231). The browser may only read and delete its own; every write
// goes through the /api/ai routes with this service client, after the route resolved the member and their app.

import { createClient as createServiceClient, type SupabaseClient } from "@supabase/supabase-js"

export function chatDb(): SupabaseClient {
  return createServiceClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!, {
    auth: { persistSession: false, autoRefreshToken: false },
  })
}

/** True when the conversation exists and belongs to this member in this app. RLS does not apply to `db`. */
export async function ownConversation(db: SupabaseClient, id: string, userId: string, tenantId: string): Promise<boolean> {
  if (!/^[0-9a-f-]{36}$/i.test(id)) return false
  const { data } = await db
    .from("ai_conversations")
    .select("id")
    .eq("id", id)
    .eq("user_id", userId)
    .eq("tenant_id", tenantId)
    .maybeSingle()
  return !!data
}
