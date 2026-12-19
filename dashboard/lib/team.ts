/**
 * Team-membership permission rules — the one place the "who may do what to whom" matrix lives, shared
 * by PATCH (change role) and DELETE (remove) in /api/team/members so the two can't drift.
 *
 *   - owner  — may act on anyone, including another owner, and may grant owner.
 *   - admin  — may manage admins and viewers, but NEVER an owner, and may NOT mint an owner.
 *   - viewer — may not manage anyone.
 *   - the LAST owner can never be removed or demoted (an account with no owner is unrecoverable).
 */

export type Role = "owner" | "admin" | "viewer"
export type MemberOp = { kind: "remove" } | { kind: "role"; to: Role }

/** HTTP status for each rejection code, so the route maps one place too. */
export const TEAM_ERROR_STATUS: Record<string, number> = {
  forbidden_not_manager: 403,
  forbidden_owner_only: 403,
  last_owner: 409,
}

/** Returns a rejection code (keys of TEAM_ERROR_STATUS), or null when the op is allowed. */
export function teamMutationError(
  caller: Role,
  target: Role,
  ownersCount: number,
  op: MemberOp,
): string | null {
  if (caller !== "owner" && caller !== "admin") return "forbidden_not_manager"

  // Touching an owner — removing one, or granting/removing the owner role — is owner-only.
  const touchesOwner = target === "owner" || (op.kind === "role" && op.to === "owner")
  if (touchesOwner && caller !== "owner") return "forbidden_owner_only"

  // Never strip the last owner.
  const demotesLastOwner = op.kind === "role" && target === "owner" && op.to !== "owner"
  const removesLastOwner = op.kind === "remove" && target === "owner"
  if ((demotesLastOwner || removesLastOwner) && ownersCount <= 1) return "last_owner"

  return null
}
