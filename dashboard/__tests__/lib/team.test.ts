import { teamMutationError } from "@/lib/team"

describe("teamMutationError — who may manage whom", () => {
  it("a viewer can manage no one", () => {
    expect(teamMutationError("viewer", "viewer", 1, { kind: "remove" })).toBe("forbidden_not_manager")
    expect(teamMutationError("viewer", "admin", 1, { kind: "role", to: "viewer" })).toBe("forbidden_not_manager")
  })

  it("an admin manages admins and viewers, but never an owner", () => {
    expect(teamMutationError("admin", "viewer", 1, { kind: "remove" })).toBeNull()
    expect(teamMutationError("admin", "admin", 1, { kind: "role", to: "viewer" })).toBeNull()
    expect(teamMutationError("admin", "owner", 2, { kind: "remove" })).toBe("forbidden_owner_only")
    // an admin can't mint an owner either
    expect(teamMutationError("admin", "admin", 2, { kind: "role", to: "owner" })).toBe("forbidden_owner_only")
  })

  it("an owner may act on another owner, and grant owner", () => {
    expect(teamMutationError("owner", "owner", 2, { kind: "remove" })).toBeNull()
    expect(teamMutationError("owner", "admin", 1, { kind: "role", to: "owner" })).toBeNull()
    expect(teamMutationError("owner", "owner", 2, { kind: "role", to: "viewer" })).toBeNull()
  })

  it("the last owner can never be removed or demoted", () => {
    expect(teamMutationError("owner", "owner", 1, { kind: "remove" })).toBe("last_owner")
    expect(teamMutationError("owner", "owner", 1, { kind: "role", to: "admin" })).toBe("last_owner")
    // keeping the last owner as owner is fine (no-op to-owner)
    expect(teamMutationError("owner", "owner", 1, { kind: "role", to: "owner" })).toBeNull()
  })
})
