import { getActiveAccess, getAgentAccess, switchAgent } from "./agent-access"
import { requestTenantID, sessionCSRFTokenFor, type AuthActor } from "./auth-session"
import { safeDecode } from "./conversation-key"
import type { Env } from "./env"
import { parseConversationKey } from "./tenancy"
import { DEFAULT_AGENT } from "./vault"

const headers = { "cache-control": "private, no-store" }
const error = (message: string, status: number) => Response.json({ error: message }, { status, headers })
const unavailable = () => error("Agent access is unavailable.", 503)

/** The auth binding always belongs to the personal tenant. Defer only the
 * explicitly shared conversation namespace to the exact Work key check. */
export function homeTenantConstraint(url: URL) {
  const path = url.pathname.match(/^\/api\/conversations\/([^/]+)/)?.[1]
  const destination = path && parseConversationKey(safeDecode(path))
  if (destination && destination.tenantID === DEFAULT_AGENT.tenantID && destination.agentID === DEFAULT_AGENT.agentID) {
    return undefined
  }
  return requestTenantID(url)
}

export async function browserSessionContext(env: Env, actor: AuthActor) {
  if (actor.kind !== "session") return error("Browser session required.", 400)
  try {
    const { active, agentScope, agents } = await getAgentAccess(env, actor)
    const binding = active && (active.tenantID === actor.binding?.tenantID && active.agentID === actor.binding.agentID
      ? actor.binding : active)
    return Response.json({
      user: { id: actor.userID, email: actor.email }, session: { id: actor.sessionID },
      binding, agents, agentScope,
      csrfToken: await sessionCSRFTokenFor(env, actor.sessionID, agentScope),
    }, { headers })
  } catch { return unavailable() }
}

export async function activeBrowserAgent(request: Request, env: Env, actor: Extract<AuthActor, { kind: "session" }>) {
  try {
    const sessionID = request.headers.get("x-aboiteau-session-id")
    if (sessionID !== null && sessionID !== actor.sessionID) return error("Sign in again.", 401)
    const selection = await getActiveAccess(env, actor)
    const expected = request.headers.get("x-aboiteau-agent-scope") ?? "initial"
    if (expected !== selection.agentScope || (expected !== "initial" && !sessionID)) {
      return Response.json({ error: "Reload the active agent.", code: "agent_scope_changed" }, { status: 409, headers })
    }
    return selection
  } catch { return unavailable() }
}

export async function personalResultsAllowed(request: Request, env: Env, actor: AuthActor) {
  if (actor.kind !== "session" || !actor.binding) return false
  const selected = await activeBrowserAgent(request, env, actor)
  return !(selected instanceof Response) && selected.active?.tenantID === actor.binding.tenantID &&
    selected.active.agentID === actor.binding.agentID
}

export function selectBrowserAgent(request: Request, env: Env, actor: AuthActor) {
  return switchAgent(request, env, actor).catch(unavailable)
}
