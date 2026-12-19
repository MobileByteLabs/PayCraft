import { NextRequest, NextResponse } from "next/server"
import { requireTenant } from "@/lib/tenant"
import { createClient } from "@supabase/supabase-js"
import { TEAM_ERROR_STATUS, teamMutationError } from "@/lib/team"

/**
 * Team member management — list (with real emails + pending state), change role, remove.
 *
 * The invite route (POST /api/team/invite) only ADDS people. This is the rest of the lifecycle the
 * dashboard was missing: the Team page could show rows but not resolve who they were, change a role,
 * or remove anyone.
 *
 * Service-role (like invite): `tenant_admins` stores only auth user ids, and auth.users is not
 * readable from the session client — so emails and the accepted/pending state (does the invited user
 * exist + has their email been confirmed) can only be resolved here. Every mutation re-checks the
 * CALLER's role server-side; the UI's affordances are a convenience, never the gate.
 *
 * Role rules:
 *   - owner  — may do anything, including act on another owner and promote to owner.
 *   - admin  — may add/remove/retitle viewers and admins, but NEVER touch an owner or mint one.
 *   - viewer — may not manage anyone.
 *   - the LAST owner can never be removed or demoted (an account with no owner is unrecoverable).
 */

const SUPABASE_URL = process.env.NEXT_PUBLIC_SUPABASE_URL!
const SERVICE_ROLE = process.env.SUPABASE_SERVICE_ROLE_KEY!
type Role = "owner" | "admin" | "viewer"

function admin() {
  return createClient(SUPABASE_URL, SERVICE_ROLE, {
    auth: { persistSession: false, autoRefreshToken: false },
  })
}

interface AdminRow { user_id: string; role: Role }

/** The caller's row + the full roster, in one read, so every rule is checked against the same state. */
async function roster(db: ReturnType<typeof admin>, tenantId: string) {
  const { data, error } = await db.from("tenant_admins").select("user_id, role").eq("tenant_id", tenantId)
  if (error) throw new Error(error.message)
  const rows = (data ?? []) as AdminRow[]
  return { rows, owners: rows.filter((r) => r.role === "owner").length }
}

/** GET — the roster with real emails + accepted/pending, resolved via service-role. Any member may read. */
export async function GET() {
  const { tenant, userId } = await requireTenant()
  const db = admin()
  const { rows } = await roster(db, tenant.id)

  const members = await Promise.all(
    rows.map(async (r) => {
      // getUserById is the only way to an email here; the owner's is also on tenants.owner_email, but
      // one path for everyone keeps the list consistent. A lookup miss degrades to the id, never a crash.
      let email: string | null = null
      let accepted = true
      try {
        const { data } = await db.auth.admin.getUserById(r.user_id)
        email = data.user?.email ?? null
        // Invited-but-not-yet-accepted: the user exists but has never confirmed / signed in.
        accepted = Boolean(data.user?.email_confirmed_at || data.user?.last_sign_in_at)
      } catch { /* degrade to id below */ }
      return {
        user_id: r.user_id,
        email: email ?? r.user_id,
        role: r.role,
        accepted,
        is_self: r.user_id === userId,
      }
    }),
  )
  return NextResponse.json({ members })
}

/** PATCH — change a member's role. Body: { user_id, role }. */
export async function PATCH(req: NextRequest) {
  const { tenant, userId } = await requireTenant()
  const body = (await req.json().catch(() => ({}))) as { user_id?: string; role?: string }
  const targetId = body.user_id
  const newRole = body.role as Role
  if (!targetId || !["owner", "admin", "viewer"].includes(newRole)) {
    return NextResponse.json({ error: "user_id + role (owner|admin|viewer) required" }, { status: 400 })
  }

  const db = admin()
  const { rows, owners } = await roster(db, tenant.id)
  const caller = rows.find((r) => r.user_id === userId)
  const target = rows.find((r) => r.user_id === targetId)
  if (!caller) return NextResponse.json({ error: "forbidden" }, { status: 403 })
  if (!target) return NextResponse.json({ error: "not a member of this app" }, { status: 404 })
  if (target.role === newRole) return NextResponse.json({ ok: true, unchanged: true })

  const denied = teamMutationError(caller.role, target.role, owners, { kind: "role", to: newRole })
  if (denied) return NextResponse.json({ error: denied }, { status: TEAM_ERROR_STATUS[denied] ?? 403 })

  const { error } = await db.from("tenant_admins").update({ role: newRole }).eq("tenant_id", tenant.id).eq("user_id", targetId)
  if (error) return NextResponse.json({ error: error.message }, { status: 500 })

  await db.rpc("audit_log_emit", {
    p_tenant_id: tenant.id,
    p_actor_user_id: userId,
    p_actor_type: "user",
    p_action: "team.role_changed",
    p_resource: `tenant_admins:tenant_id=${tenant.id}:user_id=${targetId}`,
    p_after: { user_id: targetId, from: target.role, to: newRole },
  })
  return NextResponse.json({ ok: true })
}

/** DELETE — remove a member. ?user_id=… */
export async function DELETE(req: NextRequest) {
  const { tenant, userId } = await requireTenant()
  const targetId = new URL(req.url).searchParams.get("user_id")
  if (!targetId) return NextResponse.json({ error: "user_id is required" }, { status: 400 })

  const db = admin()
  const { rows, owners } = await roster(db, tenant.id)
  const caller = rows.find((r) => r.user_id === userId)
  const target = rows.find((r) => r.user_id === targetId)
  if (!caller) return NextResponse.json({ error: "forbidden" }, { status: 403 })
  if (!target) return NextResponse.json({ error: "not a member of this app" }, { status: 404 })

  const denied = teamMutationError(caller.role, target.role, owners, { kind: "remove" })
  if (denied) return NextResponse.json({ error: denied }, { status: TEAM_ERROR_STATUS[denied] ?? 403 })

  const { error } = await db.from("tenant_admins").delete().eq("tenant_id", tenant.id).eq("user_id", targetId)
  if (error) return NextResponse.json({ error: error.message }, { status: 500 })

  await db.rpc("audit_log_emit", {
    p_tenant_id: tenant.id,
    p_actor_user_id: userId,
    p_actor_type: "user",
    p_action: "team.removed",
    p_resource: `tenant_admins:tenant_id=${tenant.id}:user_id=${targetId}`,
    p_after: { user_id: targetId, role: target.role },
  })
  return NextResponse.json({ ok: true })
}
