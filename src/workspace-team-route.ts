import type { Env } from "./env"
import { DEFAULT_AGENT, type SettingsEnv } from "./vault"
import type { AgentRef, TenancyDatabase } from "./tenancy"
import { accessResponse } from "./agent-access-grant"
import { workspaceAction, workspaceDirectory, workspaceHints } from "./workspace-team-store"
import type { DelegatedRole } from "./workspace-team"
import { readBoundedJsonResponse } from "./http-json"
import { teamRequest } from "./blood/api-workspace-team-route"

type EnvAccess = SettingsEnv & { TENANCY: TenancyDatabase }

function send(env: SettingsEnv, id: string, userID: string | null, { action, body }: { action: string; body: object }) {
  return workspaceDirectory(env, id).fetch(workspaceAction(action), {
    method: "POST", body: JSON.stringify({ userID, body }),
  })
}

function reject(plan: { error: string; status: number }) {
  return accessResponse({ error: plan.error }, plan.status)
}

function read(request: Request, limit: number) {
  return readBoundedJsonResponse(new Response(request.body), limit, 5000).catch(() => null)
}

type Target =
  | { route: "team"; env: Env; agent: AgentRef; userID: string }
  | { route: "bootstrap"; settings: SettingsEnv["SETTINGS"] | undefined; tenant: string }

function requestObject(value: unknown) {
  return value && typeof value === "object" && !Array.isArray(value) ? value : undefined
}

function requestTenant(target: Target, fromBody: boolean, body: object | undefined): unknown {
  if (!body) return undefined
  if (target.route === "bootstrap") return target.tenant
  return fromBody ? Reflect.get(body, "workspaceID") : target.agent.tenantID
}

async function directoryRequest(request: Request, suffix: string, target: Target) {
  const bootstrap = target.route === "bootstrap"
  const plan = teamRequest.start(target.route, request.method, suffix, !bootstrap || Boolean(target.settings))
  if (plan.action === "reject") return reject(plan)
  const value = plan.limit ? await read(request, plan.limit) : {}
  const body = requestObject(value)
  const tenant = requestTenant(target, plan.fromBody, body)
  const gate = teamRequest.body({ action: plan.action, bootstrap, body, tenant })
  if (gate.action === "reject") return reject(gate)
  if (!body || typeof tenant !== "string") throw new Error("Incomplete team request plan")
  const operation = { action: plan.action, body }
  if (!bootstrap) return send(target.env, tenant, target.userID, operation)
  if (!target.settings) throw new Error("Missing team settings")
  return send({ SETTINGS: target.settings }, tenant, null, operation)
}

export async function teamRoute(request: Request, env: Env, userID: string, agent: AgentRef) {
  const suffix = new URL(request.url).pathname.slice("/api/workspace/".length)
  return directoryRequest(request, suffix, { route: "team", env, userID, agent })
}

interface Current { role?: DelegatedRole; incarnation?: string; workspaceName: string }
interface Agent { agentID: string; name: string; created: number; slack: number }

async function lookup(env: EnvAccess, user: string, tenantID: string) {
  const response = await send(env, tenantID, user, { action: "access", body: {} })
  const access = teamRequest.access(response)
  if (access.action === "empty") return []
  if (access.action === "throw") throw new Error(access.error)
  const { role, incarnation, workspaceName } = await response.json<Current>()
  const membership = teamRequest.membership(role, incarnation)
  if (membership.action === "empty") return []
  const { results } = await env.TENANCY.prepare(`SELECT a.id AS agentID,a.name,a.created_at AS created,
    t.slack_team_id IS NOT NULL AS slack FROM agents a JOIN tenants t ON a.tenant_id=t.id
    WHERE t.id=?1 ORDER BY a.created_at, a.id`).bind(tenantID).all<Agent>()
  return results.map(({ agentID, name, slack, created }) => ({
    tenantID, agentID, name, role: membership.role, workspaceName, personal: membership.personal, slack: Boolean(slack),
    selector: [membership.prefix, tenantID, agentID, created, incarnation].join(":"),
  }))
}

/** Hints discover workspaces without conferring authority. The selected
 * workspace is checked live without depending on the discovery index. */
export async function teamOptions(env: EnvAccess, user: string, selector?: string | null) {
  const plan = teamRequest.options(selector, DEFAULT_AGENT.tenantID)
  if (plan.action === "hints") {
    const ids = await workspaceHints(env, user)
    return (await Promise.all(ids.map(id => lookup(env, user, id).catch(() => [])))).flat()
  }
  return plan.action === "lookup" ? lookup(env, user, plan.tenant) : []
}

export async function slackRoute(request: Request, env: Env, userID: string, agent: AgentRef) {
  const plan = teamRequest.slack(request.method)
  if (plan.action === "reject") return reject(plan)
  const value = plan.limit ? await read(request, plan.limit) : undefined
  return send(env, agent.tenantID, userID, { action: plan.action, body: { agentID: agent.agentID, value } })
}

/** Only the API operator may bootstrap administrators on ownerless
 * workspaces. The recipient still needs their verified browser session. */
export async function bootstrapRoute(request: Request, settings: SettingsEnv["SETTINGS"] | undefined, tenant: string, suffix: string) {
  return directoryRequest(request, suffix, { route: "bootstrap", settings, tenant })
}
