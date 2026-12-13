import { actorHasCapability, asCapabilityId, type SessionAuthorizationActor } from "@chester-hill-solutions/auth"
import type { AuthActor } from "./auth-session"
import { activeBrowserAgent } from "./browser-agent-access"
import type { Env } from "./env"
import type { AgentRef } from "./tenancy"
import { workspacePermissions, type WorkspacePermission } from "./workspace-permissions"
import type { TeamRole } from "./workspace-team"

export interface AuthorizedWorkspace {
  agent: AgentRef
  agentScope: string
  role: TeamRole
  actor: SessionAuthorizationActor
}

/** Build only from this request's verified selection. Never accept permissions
 * from session JSON, headers, discovery hints, or a previously authorized tab. */
export async function authorizeWorkspace(request: Request, env: Env,
  actor: Extract<AuthActor, { kind: "session" }>): Promise<Response | AuthorizedWorkspace> {
  const selection = await activeBrowserAgent(request, env, actor)
  if (selection instanceof Response) return selection
  const { active: agent, agentScope, role } = selection
  if (!agent || !role || !workspacePermissions(role).length) {
    return Response.json({ error: "workspace access denied" }, { status: 403, headers: { "cache-control": "private, no-store" } })
  }
  return {
    agent, agentScope, role,
    actor: {
      type: "session", userId: actor.userID, workspaceId: agent.tenantID,
      capabilities: new Set(workspacePermissions(role).map(asCapabilityId)),
    },
  }
}

/** An eligible actor still needs the exact agent, resource and operation checks. */
export function can(workspace: AuthorizedWorkspace, permission: WorkspacePermission): boolean {
  return workspace.actor.workspaceId === workspace.agent.tenantID && actorHasCapability(workspace.actor, permission)
}
