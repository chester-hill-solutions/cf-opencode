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
  if (selected.active.tenantID !== agent.tenantID || selected.active.agentID !== agent.agentID) return
  if (selected.role === "admin") return "admin" as const
  if (actor.binding?.tenantID === agent.tenantID && actor.binding.agentID === agent.agentID) return "owner" as const
  return undefined
}
