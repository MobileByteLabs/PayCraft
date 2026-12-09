// Server side of the PayCraft AI chat: how the agent's tool calls reach the app's data, and how a confirmed
// proposal is applied.
//
// Tools run as the REST API would for an API key, because that is where scope and tenant checks live
// (lib/api-key-auth.ts). Each chat turn mints a short-lived key for the signed-in member's app with
// tenant_api_key_create — called as the member, so the database's own admin check decides whether they may — and
// deletes it when the turn ends. The key never reaches the model or the browser.

import type { SupabaseClient } from "@supabase/supabase-js"
import { MCP_TOOLS } from "@/lib/mcp-tools"
import { chatDb } from "./chat-store"
import {
  GET as findingsGET,
  POST as findingsPOST,
  PATCH as findingsPATCH,
} from "@/app/api/v1/analytics/findings/route"
import type { ToolRun } from "./agent"

/** What a chat turn may read, plus recording findings. subscribers:read is what the attempt/analytics routes ask
 *  for; the tools that return buyers' personal data under it are not offered to the agent (lib/ai/agent.ts). */
export const READ_SCOPES = [
  "readiness:read", "providers:read", "products:read", "tenant:read", "subscribers:read", "coupons:read",
  "paywall:read", "webhooks:read", "apps:read", "onboarding:read", "analytics:write",
  // Read only — the chat agent never changes identity enforcement; the security write scope is never minted for it.
  "security:read",
]

/** Scopes for applying ONE confirmed proposal. */
export const WRITE_SCOPES = [...READ_SCOPES, "products:write", "products:sync", "paywall:write", "onboarding:write"]

export type TurnKey = { id: string; key: string }

export async function mintKey(sb: SupabaseClient, tenantId: string, scopes: string[], minutes: number): Promise<TurnKey> {
  const { data, error } = await sb.rpc("tenant_api_key_create", {
    p_tenant_id: tenantId,
    p_name: "PayCraft AI chat (temporary)",
    p_scopes: scopes,
    p_expires_at: new Date(Date.now() + minutes * 60_000).toISOString(),
  })
  const row = Array.isArray(data) ? data[0] : data
  if (error || !row?.api_key) throw new Error(error?.message === "forbidden" ? "forbidden" : "could not open a session for the AI")
  return { id: row.id, key: row.api_key }
}

/** Deletes the turn's key, so it neither lingers nor fills the app's key list. Expiry is the backstop. */
export async function dropKey(k: TurnKey | null): Promise<void> {
  if (!k) return
  const { error } = await chatDb().from("tenant_api_keys").delete().eq("id", k.id)
  if (error) console.error("ai chat: could not delete turn key", k.id, error.message)
}

const FINDINGS_PATH = "/api/v1/analytics/findings"

/** Runs one tool for `tenantId` with `key`. The model's own tenant_id, if any, is dropped. */
export async function runToolWithKey(
  name: string,
  rawArgs: Record<string, unknown>,
  tenantId: string,
  key: string,
  origin: string,
): Promise<ToolRun> {
  const { tenant_id: _ignored, ...args } = rawArgs
  const auth = `Bearer ${key}`
  let res: Response
  if (name === "paycraft_findings" || name === "paycraft_save_finding" || name === "paycraft_set_finding_status") {
    const url = new URL(FINDINGS_PATH, origin)
    url.searchParams.set("tenant_id", tenantId)
    if (name === "paycraft_findings") {
      if (typeof args.status === "string") url.searchParams.set("status", args.status)
      res = await findingsGET(new Request(url, { headers: { Authorization: auth } }))
    } else {
      const req = new Request(url, {
        method: name === "paycraft_save_finding" ? "POST" : "PATCH",
        headers: { Authorization: auth, "content-type": "application/json" },
        body: JSON.stringify(args),
      })
      res = name === "paycraft_save_finding" ? await findingsPOST(req) : await findingsPATCH(req)
    }
  } else {
    const tool = MCP_TOOLS.find((t) => t.name === name)
    if (!tool) return { ok: false, body: { error: "unknown_tool" } }
    res = await tool.invoke(args, auth, `${new URL(origin).origin}/?tenant_id=${encodeURIComponent(tenantId)}`)
  }
  const body = await res.json().catch(() => ({ error: "unreadable_response" }))
  return { ok: res.ok, body }
}
