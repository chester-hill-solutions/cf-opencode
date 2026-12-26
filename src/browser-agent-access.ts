import { getActiveAccess, getAgentAccess, switchAgent } from "./agent-access"
import { requestTenantID, sessionCSRFTokenFor, type AuthActor } from "./auth-session"
import { browserAccess as access } from "./blood/api-browser-agent-access"
import { safeDecode } from "./conversation-key"
import type { Env } from "./env"
import type { AgentRef } from "./tenancy"

type Browser = Extract<AuthActor, { kind: "session" }>
const controls = access.controls
const { headers } = controls
const error = ({ body, status }: typeof controls.required) => Response.json(body, { status, headers })
const unavailable = () => error(controls.unavailable)

function admitted(actor: AuthActor, personal: boolean): actor is Browser {
  const session = actor.kind === "session"
  return access.allowed(session, personal, personal && session && Boolean(actor.binding))
}

function home(active: AgentRef | null, actor: Browser) {
  const binding = active && actor.binding
  const tenant = active && active.tenantID === binding?.tenantID
  return access.home(Boolean(active), Boolean(tenant), Boolean(tenant && active.agentID === binding.agentID))
}

/** The auth binding always belongs to the personal tenant. Defer only the
 * namespaced conversation to the exact Work key check. */
export function homeTenantConstraint(url: URL) {
  const path = url.pathname.match(/^\/api\/conversations\/([^/]+)/)?.[1]
  if (path && access.deferTenant(safeDecode(path) ?? "")) return undefined
  return requestTenantID(url)
}

export async function browserSessionContext(env: Env, actor: AuthActor) {
  if (!admitted(actor, false)) return error(controls.required)
  try {
    const { active, agentScope, agents } = await getAgentAccess(env, actor)
    const binding = home(active, actor) ? actor.binding : active
    return Response.json({
      user: { id: actor.userID, email: actor.email }, session: { id: actor.sessionID },
      binding, agents, agentScope,
      csrfToken: await sessionCSRFTokenFor(env, actor.sessionID, agentScope),
    }, { headers })
  } catch { return unavailable() }
}

export async function activeBrowserAgent(request: Request, env: Env, actor: Browser) {
  try {
    const sessionID = request.headers.get(controls.sessionHeader)
    if (!access.current(sessionID !== null, sessionID !== null && sessionID === actor.sessionID)) return error(controls.signin)
    const selection = await getActiveAccess(env, actor)
    const expected = request.headers.get(controls.scopeHeader) ?? controls.initial
    if (!access.scope(expected === selection.agentScope, expected === controls.initial, Boolean(sessionID))) return error(controls.reload)
    return selection
  } catch { return unavailable() }
}

export async function personalResultsAllowed(request: Request, env: Env, actor: AuthActor) {
  if (!admitted(actor, true)) return false
  const selected = await activeBrowserAgent(request, env, actor)
  return !(selected instanceof Response) && home(selected.active, actor)
}

export function selectBrowserAgent(request: Request, env: Env, actor: AuthActor) {
  return switchAgent(request, env, actor).catch(unavailable)
}
