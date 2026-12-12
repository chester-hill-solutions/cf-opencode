export type TeamRole = "owner" | "admin" | "member" | "legacy"
export type DelegatedRole = "member" | "admin"
export interface WorkspaceTeam {
  workspaceID: string
  workspaceName: string
  revision: string
  role: TeamRole
  members: { userID: string; email: string; role: "owner" | DelegatedRole }[]
  invitations: { invitationID: string; email: string; role: DelegatedRole; expiresAt: number }[]
}
