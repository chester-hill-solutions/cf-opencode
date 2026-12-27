import { workspaceTeamStoreBackend as backend } from "./blood/api-workspace-team-store"
import { activeBrowserAgent } from "./browser-agent-access"
import type { AuthActor } from "./auth-session"
import type { AgentRef } from "./tenancy"
import type { Env } from "./env"

/** Session authentication and CSRF are prerequisites. Re-read the selected
 * role instead of trusting browser labels, Slack identity or Work grants. */
export async function workspaceManager(request: Request, env: Env, actor: AuthActor, agent: AgentRef) {
  if (actor.kind !== "session") return
  const selected = await activeBrowserAgent(request, env, actor)
  if (selected instanceof Response || !selected.active) return
  return backend.workspaceManager({
    agent: identity(agent),
    active: identity(selected.active),
    binding: actor.binding ? identity(actor.binding) : null,
    role: selected.role ?? null,
  }) ?? undefined
}

// Auth bindings also contain session and user metadata. Project every ref.
function identity({ tenantID, agentID }: AgentRef): AgentRef {
  return { tenantID, agentID }
}
