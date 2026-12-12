import type { Env } from "./env"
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

function send(env: SettingsEnv, id: string, userID: string, action: string, body: object) {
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
  return send(env, id, userID, action, body)
}

interface Current { role?: DelegatedRole; incarnation?: string; workspaceName: string }
interface Agent { agentID: string; name: string; created: number; slack: number }

async function lookup(env: EnvAccess, user: string, tenantID: string) {
  const response = await send(env, tenantID, user, "access", {})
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
  const tenant = selector?.startsWith("team:") && selector.split(":")[1]
  return tenant && validTenantID(tenant) ? lookup(env, user, tenant) : []
}
