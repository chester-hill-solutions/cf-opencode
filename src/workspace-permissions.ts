import type { DelegatedRole, TeamRole } from "./workspace-team"

// Eligibility within an already verified selection. A role cannot select a
// tenant, identify an actor, or substitute for an operation-specific grant.
const worker = ["work.use", "usage.read"] as const
// Work can consume configured credentials. Reading provider status and
// replacing a connection are separate operations. No role can reveal a key.
const settings = [...worker, "agent.configure", "providers.read", "providers.manage", "automations.manage"] as const
const admin = [...settings, "members.manage", "slack.manage", "approvals.persist"] as const
const owner = [...admin, "admins.manage", "agent.rename", "provider-keys.manage", "webhooks.manage",
  "github.read", "github.inspect", "github.manage", "github.disconnect"] as const

export type WorkspacePermission = typeof owner[number]

const permissions = {
  member: worker,
  // The shared Slack grant covers one agent and carries no team authority.
  legacy: settings,
  admin,
  owner,
} satisfies Record<TeamRole, readonly WorkspacePermission[]>

export function workspacePermissions(role: TeamRole | undefined): readonly WorkspacePermission[] {
  return role && Object.hasOwn(permissions, role) ? permissions[role] : []
}

export function hasWorkspacePermission(role: TeamRole | undefined, permission: WorkspacePermission): boolean {
  return workspacePermissions(role).includes(permission)
}

export function canDelegate(role: TeamRole | undefined, target: unknown): target is DelegatedRole {
  if (target === "admin") return hasWorkspacePermission(role, "admins.manage")
  return target === "member" && hasWorkspacePermission(role, "members.manage")
}
