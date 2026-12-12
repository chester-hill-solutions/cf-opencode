import type { Env } from "./env"
import { DEFAULT_AGENT } from "./vault"
import type { AgentRef, TenancyDatabase } from "./tenancy"
import { validTenantID } from "./tenancy"
import { accessResponse } from "./agent-access-grant"
import type { SettingsEnv } from "./vault"
import { workspaceAction, workspaceDirectory, workspaceHints } from "./workspace-team-store"
import type { DelegatedRole } from "./workspace-team"
import { readBoundedJsonResponse } from "./http-json"

const actions: Readonly<Record<string, string>> = {
  "GET members": "people", "POST invitations": "invite", "DELETE invitations": "cancel",
  "PATCH members": "edit", "DELETE members": "remove",
  "POST invitations/preview": "preview", "POST accept": "accept",
}
type EnvAccess = SettingsEnv & { TENANCY: TenancyDatabase }

function send(env: SettingsEnv, id: string, userID: string, { action, body }: { action: string; body: object }) {
  return workspaceDirectory(env, id).fetch(workspaceAction(action), {
    method: "POST", body: JSON.stringify({ userID, body }),
  })
}

export async function teamRoute(request: Request, env: Env, userID: string, agent: AgentRef) {
  const suffix = new URL(request.url).pathname.slice("/api/workspace/".length)
  const action = actions[request.method + " " + suffix]
  if (!action) return accessResponse({ error: "Unknown workspace operation" }, 405)
  const body = action === "people" ? {} : await readBoundedJsonResponse(new Response(request.body), 4096, 5000).catch(() => null)
  if (!body || typeof body !== "object" || Array.isArray(body)) return accessResponse({ error: "Invalid request" }, 400)
  const id = action === "accept" || action === "preview" ? Reflect.get(body, "workspaceID") : agent.tenantID
  if (!validTenantID(id)) return accessResponse({ error: "Invalid workspace" }, 400)
  return send(env, id, userID, { action, body })
}

interface Current { role?: DelegatedRole; incarnation?: string; workspaceName: string }
interface Agent { agentID: string; name: string; created: number; slack: number }

async function lookup(env: EnvAccess, user: string, tenantID: string) {
  const response = await send(env, tenantID, user, { action: "access", body: {} })
  if (response.status === 403) return []
  if (!response.ok) throw new Error("Workspace unavailable")
  const { role, incarnation, workspaceName } = await response.json<Current>()
  if (!(role === "member" || role === "admin") || !incarnation) return []
  const { results } = await env.TENANCY.prepare(`SELECT a.id AS agentID,a.name,a.created_at AS created,
    t.slack_team_id IS NOT NULL AS slack FROM agents a JOIN tenants t ON a.tenant_id=t.id
    WHERE t.id=?1 ORDER BY a.created_at, a.id`).bind(tenantID).all<Agent>()
  return results.map(({ agentID, name, slack, created }) => ({
    tenantID, agentID, name, role, workspaceName, personal: false, slack: Boolean(slack),
    selector: ["team", tenantID, agentID, created, incarnation].join(":"),
  }))
}

/** Hints discover workspaces without conferring authority. The selected
 * workspace is checked live without depending on the discovery index. */
export async function teamOptions(env: EnvAccess, user: string, selector?: string | null) {
  if (selector === undefined) {
    const ids = await workspaceHints(env, user)
    return (await Promise.all(ids.map(id => lookup(env, user, id).catch(() => [])))).flat()
  }
  if (!selector) return []
  const tenant = selector.startsWith("team:") ? selector.split(":")[1] : DEFAULT_AGENT.tenantID
  return tenant && validTenantID(tenant) ? lookup(env, user, tenant) : []
}

export async function slackRoute(request: Request, env: Env, userID: string, agent: AgentRef) {
  if (request.method !== "GET" && request.method !== "PUT") return accessResponse({ error: "Invalid operation" }, 405)
  const value = request.method === "GET" ? undefined : await readBoundedJsonResponse(new Response(request.body), 16384, 5000).catch(() => null)
  return send(env, agent.tenantID, userID, { action: "slack", body: { agentID: agent.agentID, value } })
}

/** Only the API operator may bootstrap administrators on ownerless
 * workspaces. The recipient still needs their verified browser session. */
export async function bootstrapRoute(request: Request, settings: SettingsEnv["SETTINGS"] | undefined, tenant: string, suffix: string) {
  if (!settings) return accessResponse({ error: "Workspace unavailable" }, 503)
  const action = actions[request.method + " " + suffix]
  if (!action || !["people", "invite", "cancel", "remove"].includes(action)) return accessResponse({ error: "Unknown operation" }, 405)
  const body = action === "people" ? {} : await readBoundedJsonResponse(new Response(request.body), 4096, 5000).catch(() => null)
  if (!body || typeof body !== "object" || Array.isArray(body)) return accessResponse({ error: "Invalid request" }, 400)
  if (action === "invite" && Reflect.get(body, "role") !== "admin") return accessResponse({ error: "Administrator role required" }, 400)
  return workspaceDirectory({ SETTINGS: settings }, tenant).fetch(workspaceAction(action), {
    method: "POST", body: JSON.stringify({ userID: null, body }),
  })
}
