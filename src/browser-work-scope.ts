import { manageProviderKeys } from "./provider-channel/keys"
import { teamRoute, slackRoute } from "./workspace-team-route"
import { agentNameRoute } from "./agent-name-route"
import { agentAutomations } from "./agent-automations"
import { webhookManagement } from "./automation-webhook-route"
import { agentProviderRoute, saveWithLiveModel } from "./agent-provider-route"
import { activeBrowserAgent } from "./browser-agent-access"
import type { AuthActor } from "./auth-session"
import { PINNED_STARTS_HEADER } from "./agent-preferences"
import { browserAccess } from "./blood/api-browser-agent-access"
import { browserWork as work, type WorkRoute } from "./blood/api-browser-work-scope"
import type { Env } from "./env"
import { readBoundedJsonResponse } from "./http-json"
import { agentKeyPrefix, type AgentRef } from "./tenancy"
import { agentSettingsName } from "./vault"
import { branchReference, parseWorkspaceRepositoryBinding } from "./workspace-repository"
import { settingsDo } from "./worker-routes"

type BrowserActor = Extract<AuthActor, { kind: "session" }>
const { headers: noStore, sessionHeader, scopeHeader } = browserAccess.controls
const plans = work.controls
function failure({ error, status }: typeof plans.denied) {
  return Response.json({ error }, { status, headers: noStore })
}
const unavailable = () => failure(plans.unavailable)

function registryItem(value: unknown, agent: AgentRef) {
  if (!value || typeof value !== "object") return []
  const { key, lastSeenAt, branch } = value as { key?: unknown; lastSeenAt?: unknown; branch?: unknown }
  if (typeof key !== "string") return []
  switch (work.registry(key, agent, lastSeenAt, branch)) {
    case 1: return [{ key, lastSeenAt }]
    case 2: return [{ key, lastSeenAt, branch: branchReference(branch) }]
    default: return []
  }
}

/** Only acknowledge a browser save once another signed-in device can find it.
 * An identical retry reads the existing binding and repairs a missing index row. */
export async function indexBrowserBranch(env: Env, key: string, browser: boolean, saved: Response): Promise<Response> {
  if (!work.index(browser, browser && saved.ok)) return saved
  try {
    const body = await saved.json<{ workspaceRepository: unknown }>()
    const workspaceRepository = parseWorkspaceRepositoryBinding(body.workspaceRepository)
    const indexed = await settingsDo(env, "/conversations", { key, branch: branchReference(workspaceRepository) })
    if (indexed.ok) return Response.json({ workspaceRepository }, { status: saved.status, headers: noStore })
  } catch {
    // An interrupted registry write must not turn into a false acknowledgement.
  }
  return failure(plans.unconfirmed)
}

async function scopedRegistry(env: Env, agent: AgentRef): Promise<Response> {
  const response = await settingsDo(env, `/conversations?agentPrefix=${encodeURIComponent(agentKeyPrefix(agent))}`)
  if (!response.ok) return unavailable()
  const { conversations } = await response.json() as { conversations?: unknown }
  if (!Array.isArray(conversations)) return unavailable()
  return Response.json({ conversations: conversations.flatMap(item => registryItem(item, agent)) },
    { headers: noStore })
}

async function scopedUsage(env: Env, agent: AgentRef): Promise<Response> {
  const settings = env.SETTINGS.getByName(agentSettingsName(agent))
  const [usage, config] = await Promise.all([settings.fetch("https://settings/usage/today"), settings.fetch("https://settings/get")])
  if (!usage.ok || !config.ok) return unavailable()
  const [totals, { dailyBudgetUSD }] = await Promise.all([usage.json<Record<string, unknown>>(), config.json<{ dailyBudgetUSD?: number }>()])
  return Response.json({ ...totals, budgetUSD: dailyBudgetUSD ?? plans.budgetUSD }, { headers: noStore })
}

async function scopedPreferences(request: Request, env: Env, agent: AgentRef, route: "preferences" | "save"): Promise<Response> {
  const settings = env.SETTINGS.getByName(agentSettingsName(agent))
  const target = "https://settings/preferences"
  if (route === "preferences") {
    const current = await settings.fetch(target)
    if (env.WORKSPACE_PINNED_STARTS !== "true") return current
    const response = new Response(current.body, current)
    response.headers.set(PINNED_STARTS_HEADER, "1")
    return response
  }
  // Never hold the agent's serialized Settings queue open for a client upload.
  const value = await readBoundedJsonResponse(new Response(request.body), plans.limit, plans.timeout).catch(() => null)
  if (!work.preferences(value)) return failure(plans.invalid)
  return saveWithLiveModel(env, agent, settings, value)
}

/** Only an explicitly allowed browser operation may reach the existing Work table. */
export async function browserWorkBoundary(request: Request, env: Env, url: URL, actor: AuthActor): Promise<Response | undefined> {
  if (actor.kind === "bearer") return undefined
  const { method } = request
  const { pathname } = url
  try {
    const selection = await activeBrowserAgent(request, env, actor)
    if (selection instanceof Response) return selection
    const { active: agent, agentScope } = selection
    const route = work.route(method, pathname, selection, sameTenant(actor, agent))
    if (route === "pass") return undefined
    if (!agent) return failure(plans.denied)
    if (route === "slack") return slackRoute(request, env, actor.userID, agent).catch(unavailable)
    if (route === "team") return teamRoute(request, env, actor.userID, agent).catch(unavailable)
    const delegated = await delegatedAction(route, env, agent)
    if (delegated) return delegated
    return scopedAction({ route, request, env, url, actor, agent, agentScope })
  } catch { return unavailable() }
}

async function delegatedAction(route: WorkRoute, env: Env, agent: AgentRef) {
  if (route !== "admin") return
  const row = await env.TENANCY?.prepare("SELECT name FROM agents WHERE id=?1 AND tenant_id=?2")
    .bind(agent.agentID, agent.tenantID).first<{ name: string }>()
  if (!row) return unavailable()
  return Response.json({ name: row.name, ...plans.admin }, { headers: noStore })
}

function sameTenant(actor: BrowserActor, agent: AgentRef | null) {
  return Boolean(agent && actor.binding?.tenantID === agent.tenantID)
}

interface Action {
  route: WorkRoute; request: Request; env: Env; url: URL
  actor: BrowserActor; agent: AgentRef; agentScope: string
}

function scopedAction(action: Action) {
  const { route, request, env, agent } = action
  switch (route) {
    case "preferences":
    case "save": return scopedPreferences(request, env, agent, route).catch(unavailable)
    case "registry": return scopedRegistry(env, agent).catch(unavailable)
    case "usage": return scopedUsage(env, agent).catch(unavailable)
    case "snapshot": return new Response(null, { status: plans.snapshot, headers: noStore })
    default: return agentAction(action)
  }
}

function agentAction({ route, request, env, url, actor, agent, agentScope }: Action) {
  switch (route) {
    case "keys": return manageProviderKeys(request, env, actor, { agent, scope: agentScope }).catch(unavailable)
    case "name": return agentNameRoute(request, env, actor, agent)
    case "webhook": {
      const session = request.headers.get(sessionHeader) === actor.sessionID
      if (!work.selected(session, session && request.headers.get(scopeHeader) === agentScope)) return failure(plans.denied)
      return webhookManagement(request, env, agent, actor.userID).catch(unavailable)
    }
    case "automations": return agentAutomations(env, url, agent).catch(unavailable)
    case "provider": return agentProviderRoute(request, env, agent, JSON.stringify([actor.userID, actor.sessionID, agentScope])).catch(unavailable)
    default: return failure(plans.denied)
  }
}
