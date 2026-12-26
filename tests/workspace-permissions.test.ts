import { describe, expect, test } from "bun:test"
import { canDelegate, hasWorkspacePermission, workspacePermissions, type WorkspacePermission } from "../src/workspace-permissions"
import type { TeamRole } from "../src/workspace-team"

const actions: Record<WorkspacePermission, readonly TeamRole[]> = {
  "work.use": ["owner", "admin", "member", "legacy"],
  "usage.read": ["owner", "admin", "member", "legacy"],
  "providers.read": ["owner", "admin", "legacy"],
  "providers.manage": ["owner", "admin", "legacy"],
  "agent.configure": ["owner", "admin", "legacy"],
  "automations.manage": ["owner", "admin", "legacy"],
  "members.manage": ["owner", "admin"],
  "slack.manage": ["owner", "admin"],
  "approvals.persist": ["owner", "admin"],
  "admins.manage": ["owner"],
  "agent.rename": ["owner"],
  "provider-keys.manage": ["owner"],
  "webhooks.manage": ["owner"],
  "github.read": ["owner"],
  "github.inspect": ["owner"],
  "github.manage": ["owner"],
  "github.disconnect": ["owner"],
}

describe("workspace role eligibility", () => {
  for (const role of ["owner", "admin", "member", "legacy"] as const) {
    test(role, () => {
      for (const permission of Object.keys(actions) as WorkspacePermission[]) {
        const allowed = actions[permission].includes(role)
        expect(hasWorkspacePermission(role, permission)).toBe(allowed)
      }
      expect(canDelegate(role, "member")).toBe(role === "owner" || role === "admin")
      expect(canDelegate(role, "admin")).toBe(role === "owner")
      for (const target of ["owner", "legacy", "caller", null]) expect(canDelegate(role, target)).toBe(false)
      expect(hasWorkspacePermission(role, "providers.reveal" as WorkspacePermission)).toBe(false)
    })
  }

  test("missing, unknown and inherited names confer no access", () => {
    for (const role of [undefined, "caller", "constructor", "__proto__"]) {
      expect(workspacePermissions(role as TeamRole | undefined)).toEqual([])
    }
  })
})
