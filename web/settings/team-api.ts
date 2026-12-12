import type { DelegatedRole, WorkspaceTeam } from "../../src/workspace-team"
import { ApiError } from "../shared/api"
import { agentApi } from "./agent-api"

export type Invite = { email: string; role: DelegatedRole }
export type Invitation = { workspaceID: string; invitationID: string; token: string; expiresAt: number }
export type TeamChange =
  | { kind: "revoke"; invitationID: string; email: string }
  | { kind: "remove"; userID: string; email: string }
  | { kind: "role"; userID: string; email: string; role: DelegatedRole }

const members = "/api/workspace/members"
const invitations = "/api/workspace/invitations"

function validTeam(team: WorkspaceTeam, workspaceID: string) {
  if (team?.workspaceID !== workspaceID || !team.revision || typeof team.revision !== "string") {
    throw new Error("Workspace changed")
  }
  if (team.role !== "admin" && team.role !== "owner") throw new ApiError(403, "No membership access")
  if (!Array.isArray(team.members) || !Array.isArray(team.invitations)) throw new Error("Roster unavailable")
  return team
}

export async function readTeam(workspaceID: string) {
  return validTeam(await agentApi<WorkspaceTeam>(members), workspaceID)
}

export async function issueInvitation(team: WorkspaceTeam, invite: Invite): Promise<Invitation> {
  if (team.role !== "owner" && (team.role !== "admin" || invite.role !== "member")) throw new ApiError(403, "Role unavailable")
  const body = { email: invite.email.trim(), role: invite.role, expectedRevision: team.revision }
  const result = await agentApi<Invitation>(invitations, { method: "POST", body })
  if (result?.workspaceID !== team.workspaceID || !result.invitationID || !result.token || !Number.isFinite(result.expiresAt)) {
    throw new Error("Invitation unavailable")
  }
  return result
}

export async function changeTeam(team: WorkspaceTeam, change: TeamChange) {
  const expectedRevision = team.revision
  if (change.kind === "revoke") {
    const body = { invitationID: change.invitationID, expectedRevision }
    return validTeam(await agentApi<WorkspaceTeam>(invitations, { method: "DELETE", body }), team.workspaceID)
  }
  const body = { userID: change.userID, expectedRevision, ...(change.kind === "role" ? { role: change.role } : {}) }
  const method = change.kind === "role" ? "PATCH" : "DELETE"
  return validTeam(await agentApi<WorkspaceTeam>(members, { method, body }), team.workspaceID)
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
