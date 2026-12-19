"use client"

import { useState, useEffect } from "react"
import { useQuery, useQueryClient } from "@tanstack/react-query"
import { UserPlus, Shield, Trash2, X, Loader2, Clock } from "lucide-react"
import { Badge } from "@/components/ui/badge"
import { useDashboard } from "@/components/app-providers"
import { LoadingRows, LoadError } from "@/components/dashboard/account-queries"

type Role = "owner" | "admin" | "viewer"

interface Member {
  user_id: string
  email: string
  role: Role
  accepted: boolean
  is_self: boolean
}

const ROLE_LABEL: Record<Role, string> = { owner: "Owner", admin: "Admin", viewer: "Viewer" }

const RBAC_ROLES = [
  { name: "Owner", description: "Full access to all dashboard features, billing, and team management." },
  { name: "Admin", description: "Manage products, plans, and billing. Can manage admins and viewers, not owners." },
  { name: "Viewer", description: "Read-only access to analytics, logs, and product details." },
]

export function TeamClient() {
  const { tenantId } = useDashboard()
  const queryClient = useQueryClient()

  const membersQuery = useQuery({
    queryKey: ["team-members", tenantId],
    queryFn: async (): Promise<Member[]> => {
      const res = await fetch("/api/team/members")
      if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error ?? "Couldn't load team")
      return (await res.json()).members as Member[]
    },
  })

  const members = membersQuery.data ?? []
  const owners = members.filter((m) => m.role === "owner").length
  const callerRole = members.find((m) => m.is_self)?.role ?? "viewer"
  const canManage = callerRole === "owner" || callerRole === "admin"
  // An admin may manage everyone except an owner; only an owner may touch an owner.
  const mayManage = (m: Member) => canManage && (m.role !== "owner" || callerRole === "owner")
  const mayRemove = (m: Member) => mayManage(m) && !(m.role === "owner" && owners <= 1)

  const [showInviteModal, setShowInviteModal] = useState(false)
  const [inviteEmail, setInviteEmail] = useState("")
  const [inviteRole, setInviteRole] = useState<"viewer" | "admin">("viewer")
  const [submitting, setSubmitting] = useState(false)
  const [feedback, setFeedback] = useState<{ kind: "success" | "error"; text: string } | null>(null)
  const [busyId, setBusyId] = useState<string | null>(null)
  const [rowError, setRowError] = useState<string | null>(null)

  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (e.key === "Escape") setShowInviteModal(false)
    }
    window.addEventListener("keydown", onKey)
    return () => window.removeEventListener("keydown", onKey)
  }, [])

  const refetchMembers = () => queryClient.invalidateQueries({ queryKey: ["team-members", tenantId] })

  async function handleInvite(e: React.FormEvent) {
    e.preventDefault()
    setSubmitting(true)
    setFeedback(null)
    try {
      const res = await fetch("/api/team/invite", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ email: inviteEmail, role: inviteRole }),
      })
      if (res.ok) {
        setFeedback({ kind: "success", text: `Invite sent to ${inviteEmail}.` })
        await refetchMembers() // the invited member now shows in the table as Pending
        setInviteEmail("")
        setInviteRole("viewer")
        setTimeout(() => { setShowInviteModal(false); setFeedback(null) }, 1600)
      } else {
        const body = await res.json().catch(() => ({}))
        setFeedback({ kind: "error", text: body.error ?? "Couldn't send invite. Try again." })
      }
    } catch {
      setFeedback({ kind: "error", text: "Network error. Try again." })
    } finally {
      setSubmitting(false)
    }
  }

  async function changeRole(m: Member, role: Role) {
    setRowError(null)
    setBusyId(m.user_id)
    try {
      const res = await fetch("/api/team/members", {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ user_id: m.user_id, role }),
      })
      if (!res.ok) setRowError((await res.json().catch(() => ({}))).error ?? "Couldn't change role.")
      await refetchMembers()
    } finally {
      setBusyId(null)
    }
  }

  async function removeMember(m: Member) {
    if (!confirm(`Remove ${m.email} from this app?`)) return
    setRowError(null)
    setBusyId(m.user_id)
    try {
      const res = await fetch(`/api/team/members?user_id=${encodeURIComponent(m.user_id)}`, { method: "DELETE" })
      if (!res.ok) setRowError((await res.json().catch(() => ({}))).error ?? "Couldn't remove member.")
      await refetchMembers()
    } finally {
      setBusyId(null)
    }
  }

  return (
    <div>
      {/* Page Header */}
      <div className="flex justify-between items-end mb-8">
        <div>
          <h2 className="text-3xl font-extrabold text-ink-900 tracking-tight">Team</h2>
          <p className="text-ink-500 mt-1">
            Manage this app&apos;s members and their roles.{" "}
            <span className="font-semibold text-ink-700">
              {membersQuery.isPending ? "…" : members.length} members
            </span>
            . Access is per app — invite someone to each app they need.
          </p>
        </div>
        {canManage && (
          <button
            onClick={() => setShowInviteModal(true)}
            className="px-5 py-2.5 bg-brand-600 text-white font-bold text-sm rounded-lg hover:bg-brand-700 hover:shadow-lg hover:shadow-brand-600/20 transition-all active:scale-95 flex items-center gap-2"
          >
            <UserPlus className="w-4 h-4" strokeWidth={2} />
            Invite member
          </button>
        )}
      </div>

      {rowError && (
        <div role="alert" className="mb-6 rounded-lg bg-danger-50 border border-danger-200 px-4 py-2.5 text-sm text-danger-700">
          {rowError}
        </div>
      )}

      <div className="grid grid-cols-12 gap-8">
        {/* Members Table */}
        <div className="col-span-12 lg:col-span-9 space-y-8">
          <div className="bg-white rounded-xl border border-ink-200 shadow-sm overflow-hidden">
            {membersQuery.isPending ? (
              <LoadingRows label="Loading team members…" />
            ) : membersQuery.isError ? (
              <LoadError what="team members" error={membersQuery.error as Error} onRetry={() => void membersQuery.refetch()} />
            ) : (
              <table className="w-full text-left border-collapse">
                <thead>
                  <tr className="bg-ink-50/50 border-b border-ink-200">
                    <th className="px-6 py-4 text-[11px] font-bold text-ink-400 uppercase tracking-widest">Member</th>
                    <th className="px-6 py-4 text-[11px] font-bold text-ink-400 uppercase tracking-widest">Role</th>
                    <th className="px-6 py-4 text-[11px] font-bold text-ink-400 uppercase tracking-widest">Status</th>
                    <th className="px-6 py-4 text-[11px] font-bold text-ink-400 uppercase tracking-widest text-right">Actions</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-ink-100">
                  {members.map((m) => {
                    const initials = m.email.slice(0, 2).toUpperCase()
                    const busy = busyId === m.user_id
                    const roleOptions: Role[] = callerRole === "owner" ? ["owner", "admin", "viewer"] : ["admin", "viewer"]
                    return (
                      <tr key={m.user_id} className="hover:bg-ink-50/50 transition-colors">
                        <td className="px-6 py-4">
                          <div className="flex items-center gap-3">
                            <div className="w-9 h-9 rounded-full bg-gradient-to-br from-ink-400 to-ink-600 flex items-center justify-center text-white text-xs font-bold flex-shrink-0">
                              {initials}
                            </div>
                            <p className="text-[13px] font-semibold text-ink-900">
                              {m.email}
                              {m.is_self && <span className="text-ink-400 font-normal"> (you)</span>}
                            </p>
                          </div>
                        </td>
                        <td className="px-6 py-4">
                          {mayManage(m) ? (
                            <select
                              value={m.role}
                              disabled={busy}
                              onChange={(e) => void changeRole(m, e.target.value as Role)}
                              className="px-2.5 py-1.5 bg-white border border-ink-200 rounded-md text-xs font-medium focus:ring-2 focus:ring-brand-600/20 focus:border-brand-600 outline-none disabled:opacity-60"
                            >
                              {roleOptions.map((r) => (
                                <option key={r} value={r}>{ROLE_LABEL[r]}</option>
                              ))}
                            </select>
                          ) : (
                            <Badge tone="neutral">{ROLE_LABEL[m.role]}</Badge>
                          )}
                        </td>
                        <td className="px-6 py-4">
                          {m.accepted ? (
                            <div className="flex items-center gap-1.5 text-success-600 font-semibold text-xs">
                              <span className="w-1.5 h-1.5 rounded-full bg-success-500" />
                              Active
                            </div>
                          ) : (
                            <div className="flex items-center gap-1.5 text-ink-500 font-semibold text-xs">
                              <Clock className="w-3 h-3" strokeWidth={2} />
                              Pending invite
                            </div>
                          )}
                        </td>
                        <td className="px-6 py-4 text-right">
                          {mayRemove(m) ? (
                            <button
                              onClick={() => void removeMember(m)}
                              disabled={busy}
                              aria-label={`Remove ${m.email}`}
                              className="p-1.5 text-ink-400 hover:text-danger-600 transition-colors rounded-md hover:bg-ink-50 disabled:opacity-40"
                            >
                              {busy ? <Loader2 className="w-4 h-4 animate-spin" /> : <Trash2 className="w-4 h-4" strokeWidth={2} />}
                            </button>
                          ) : (
                            <span className="text-ink-300">—</span>
                          )}
                        </td>
                      </tr>
                    )
                  })}
                </tbody>
              </table>
            )}
          </div>
        </div>

        {/* RBAC Sidebar */}
        <div className="col-span-12 lg:col-span-3">
          <div className="sticky top-24 space-y-4">
            <div className="bg-white rounded-xl border border-ink-200 p-6 shadow-sm">
              <div className="flex items-center gap-2 mb-4 text-ink-900">
                <Shield className="w-4 h-4 text-brand-600" strokeWidth={2} />
                <h3 className="font-bold text-sm">Role Permissions</h3>
              </div>
              <div className="space-y-6">
                {RBAC_ROLES.map((r) => (
                  <div key={r.name} className="flex gap-3">
                    <div className="shrink-0 w-8 h-8 rounded-lg bg-ink-100 flex items-center justify-center">
                      <Shield className="w-4 h-4 text-ink-500" strokeWidth={2} />
                    </div>
                    <div>
                      <p className="text-[12px] font-bold text-ink-900 mb-0.5">{r.name}</p>
                      <p className="text-[12px] text-ink-500 leading-relaxed">{r.description}</p>
                    </div>
                  </div>
                ))}
              </div>
            </div>
          </div>
        </div>
      </div>

      {/* Invite Modal */}
      {showInviteModal && (
        <div className="fixed inset-0 z-[100] flex items-center justify-center p-4 bg-ink-900/40 backdrop-blur-sm animate-fade-in">
          <div className="w-full max-w-md bg-white rounded-2xl shadow-xl border border-ink-200 overflow-hidden">
            <div className="px-6 pt-6 pb-4 flex justify-between items-center">
              <h3 className="text-xl font-extrabold text-ink-900 tracking-tight">Invite team member</h3>
              <button
                onClick={() => setShowInviteModal(false)}
                className="p-2 text-ink-400 hover:text-ink-600 transition-colors rounded-full hover:bg-ink-50"
              >
                <X className="w-5 h-5" strokeWidth={2} />
              </button>
            </div>
            <form onSubmit={handleInvite}>
              <div className="px-6 py-4 space-y-6">
                <div className="space-y-1.5">
                  <label className="text-[11px] font-bold text-ink-400 uppercase tracking-widest">Email Address</label>
                  <input
                    type="email"
                    required
                    value={inviteEmail}
                    onChange={(e) => setInviteEmail(e.target.value)}
                    placeholder="email@company.com"
                    className="w-full px-4 py-2.5 bg-ink-50 border border-ink-200 rounded-lg text-sm focus:ring-2 focus:ring-brand-600/20 focus:border-brand-600 transition-all outline-none"
                  />
                </div>
                <div className="space-y-1.5">
                  <label className="text-[11px] font-bold text-ink-400 uppercase tracking-widest">Select Role</label>
                  <select
                    value={inviteRole}
                    onChange={(e) => setInviteRole(e.target.value as "viewer" | "admin")}
                    className="w-full px-4 py-2.5 bg-ink-50 border border-ink-200 rounded-lg text-sm appearance-none focus:ring-2 focus:ring-brand-600/20 focus:border-brand-600 transition-all outline-none"
                  >
                    <option value="viewer">Viewer (Read-only)</option>
                    <option value="admin">Admin (Management access)</option>
                  </select>
                  <p className="text-[11px] text-ink-500 italic mt-2">
                    They receive an activation link by email and show as Pending until they accept.
                  </p>
                </div>
                {feedback && (
                  <div
                    role={feedback.kind === "error" ? "alert" : "status"}
                    className={`rounded-lg px-3 py-2 text-sm animate-fade-in ${
                      feedback.kind === "success"
                        ? "bg-success-50 border border-success-200 text-success-700"
                        : "bg-danger-50 border border-danger-200 text-danger-700"
                    }`}
                  >
                    {feedback.text}
                  </div>
                )}
              </div>
              <div className="px-6 py-6 bg-ink-50/50 flex justify-end gap-3 border-t border-ink-100">
                <button
                  type="button"
                  onClick={() => setShowInviteModal(false)}
                  className="px-4 py-2 text-sm font-bold text-ink-600 hover:text-ink-900 transition-colors"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={submitting}
                  className="px-6 py-2 bg-brand-600 text-white font-bold text-sm rounded-lg hover:bg-brand-700 hover:shadow-lg hover:shadow-brand-600/20 transition-all active:scale-95 disabled:opacity-60 disabled:cursor-not-allowed flex items-center gap-2"
                >
                  {submitting && <Loader2 className="w-4 h-4 animate-spin" />}
                  {submitting ? "Sending…" : "Send invite"}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  )
}
