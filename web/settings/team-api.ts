import { canDelegate, hasWorkspacePermission } from "../../src/workspace-permissions"
import type { DelegatedRole, TeamRole, WorkspaceTeam } from "../../src/workspace-team"
import { ApiError } from "../shared/api"
import { agentApi } from "./agent-api"

export type Invite = { email: string; role: DelegatedRole }
export type Invitation = { workspaceID: string; invitationID: string; token: string; expiresAt: number }
export type TeamChange =
  | { kind: "revoke"; invitationID: string; email: string }
  | { kind: "remove"; userID: string; email: string }
  | { kind: "role"; userID: string; email: string; from: DelegatedRole; role: DelegatedRole }

const members = "/api/workspace/members"
const invitations = "/api/workspace/invitations"

export type TeamScope = { workspaceID: string; role: TeamRole; viewer: string }

function checkMembership(team: WorkspaceTeam, { role, viewer }: TeamScope) {
  if (!team.members.some(person => person.userID === viewer && person.role === role)) {
    throw new ApiError(409, "Membership changed")
  }
}

function validTeam(team: WorkspaceTeam, scope: TeamScope) {
  if (team?.workspaceID !== scope.workspaceID || !team.revision || typeof team.revision !== "string") {
    throw new ApiError(409, "Workspace changed")
  }
  if (!hasWorkspacePermission(team.role, "members.manage")) throw new ApiError(403, "No membership access")
  if (team.role !== scope.role) throw new ApiError(409, "Role changed")
  if (!Array.isArray(team.members) || !Array.isArray(team.invitations)) throw new Error("Roster unavailable")
  checkMembership(team, scope)
  return team
}

export async function readTeam(scope: TeamScope) {
  return validTeam(await agentApi<WorkspaceTeam>(members), scope)
}

export async function issueInvitation(team: WorkspaceTeam, invite: Invite): Promise<Invitation> {
  if (!canDelegate(team.role, invite.role)) throw new ApiError(403, "Role unavailable")
  const body = { email: invite.email.trim(), role: invite.role, expectedRevision: team.revision }
  const result = await agentApi<Invitation>(invitations, { method: "POST", body })
  if (result?.workspaceID !== team.workspaceID || !result.invitationID || !result.token || !Number.isFinite(result.expiresAt)) {
    throw new Error("Invitation unavailable")
  }
  return result
}

export async function changeTeam(team: WorkspaceTeam, change: TeamChange, scope: TeamScope) {
  const expectedRevision = team.revision
  if (change.kind === "revoke") {
    const body = { invitationID: change.invitationID, expectedRevision }
    return validTeam(await agentApi<WorkspaceTeam>(invitations, { method: "DELETE", body }), scope)
  }
  const body = { userID: change.userID, expectedRevision, ...(change.kind === "role" ? { role: change.role } : {}) }
  const method = change.kind === "role" ? "PATCH" : "DELETE"
  return validTeam(await agentApi<WorkspaceTeam>(members, { method, body }), scope)
}

export function teamFailure(error: unknown, loading: boolean) {
  if (error instanceof ApiError) {
    switch (error.status) {
      case 400: return "Check the email address and role. The person may already have access or a pending invitation."
      case 401: return "Your session expired. Sign in again."
      case 403: return "You no longer have permission to manage people here."
      case 409: return "Workspace access changed elsewhere. Reload people and review the changes before trying again."
      case 410: return "This invitation has expired. Reload people to see current invitations."
    }
  }
  return loading ? "Couldn’t load workspace members. Check your connection and try again."
    : "Couldn’t confirm the change. Reload people to check the result. If an invitation link was lost, revoke it and create another."
}
