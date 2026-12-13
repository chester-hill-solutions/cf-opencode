import { keyPath, manageProviderKeys } from "./provider-channel/keys"
import { teamRoute, slackRoute } from "./workspace-team-route"
import { agentNameRoute } from "./agent-name-route"
import { agentAutomations } from "./agent-automations"
import { webhookManagement } from "./automation-webhook-route"
import { agentProviderRoute, saveWithLiveModel } from "./agent-provider-route"
import { activeBrowserAgent } from "./browser-agent-access"
import type { AuthActor } from "./auth-session"
import { AGENT_PREFERENCES_PATH, PINNED_STARTS_HEADER } from "./agent-preferences"
import type { TeamRole } from "./workspace-team"
import type { BrowserQuestionAccess } from "./questions"
import { isBranchConversation, KEY_PATTERN, safeDecode } from "./conversation-key"
import type { Env } from "./env"
import { readBoundedJsonResponse } from "./http-json"
import { agentKeyPrefix, parseConversationKey, type AgentRef } from "./tenancy"
import { agentSettingsName } from "./vault"
import { branchReference, parseWorkspaceRepositoryBinding } from "./workspace-repository"
import { settingsDo } from "./worker-routes"

type BrowserActor = Extract<AuthActor, { kind: "session" }>
const noStore = { "cache-control": "private, no-store" }
const browserPaths: Readonly<Record<string, readonly RegExp[]>> = {
  GET: [
    /^$/, /^(?:context|events|questions)$/, /^turns(?:\/[^/]+(?:\/reply)?)?$/,
    /^workspace\/(?:profile|discard|repository|preflight|sync|publish|automation)$/,
    /^workspace\/review(?:\/(?:changes|patch|summary|source-checkpoint\/patch))?$/,
  ],
  POST: [
    /^messages(?:\/replay)?$/, /^questions\/[^/]+$/, /^turns\/[^/]+\/cancel$/,
    /^workspace\/(?:discard|sync|publish|review\/(?:restore|github-ci))$/,
    /^workspace\/automation\/(?:preview|run|github\/preview|slack-destination\/verify)$/,
  ],
  DELETE: [/^workspace\/automation$/],
  PUT: [/^workspace\/(?:automation|profile|repository|sync)$/],
}

function denied(): Response { return Response.json({ error: "workspace access denied" }, { status: 403, headers: noStore }) }
function unavailable(): Response { return Response.json({ error: "workspace scope is unavailable" }, { status: 503, headers: noStore }) }

function isAgentKey(key: string, agent: AgentRef): boolean {
  const parsed = parseConversationKey(key)
  return KEY_PATTERN.test(key) && parsed?.tenantID === agent.tenantID && parsed.agentID === agent.agentID && key.length > agentKeyPrefix(agent).length
}

function scopedConversation(request: Request, parts: string[], agent: AgentRef): boolean {
  if (parts[0] !== "api" || parts[1] !== "conversations" || !parts[2]) return false
  const key = safeDecode(parts[2])
  if (parts[3] === "questions" && isBranchConversation(key)) return false
  const allowed = browserPaths[request.method]
  return Boolean(key && isAgentKey(key, agent) && allowed?.some(pattern => pattern.test(parts.slice(3).join("/"))))
}

interface RegistryItem { key: string; lastSeenAt: number; branch?: unknown }

function registryItem({ key, lastSeenAt, branch }: RegistryItem) {
  return branch === undefined ? { key, lastSeenAt } : { key, lastSeenAt, branch: branchReference(branch) }
}

/** Only acknowledge a browser save once another signed-in device can find it.
 * An identical retry reads the existing binding and repairs a missing index row. */
export async function indexBrowserBranch(env: Env, key: string, browser: boolean, saved: Response): Promise<Response> {
  if (!browser || !saved.ok) return saved
  try {
    const body = await saved.json<{ workspaceRepository: unknown }>()
    const workspaceRepository = parseWorkspaceRepositoryBinding(body.workspaceRepository)
    const indexed = await settingsDo(env, "/conversations", { key, branch: branchReference(workspaceRepository) })
    if (indexed.ok) return Response.json({ workspaceRepository }, { status: saved.status, headers: noStore })
  } catch {
    // An interrupted registry write must not turn into a false acknowledgement.
  }
  return Response.json({ error: "Could not confirm this branch in Work. Check the saved branch." },
    { status: 503, headers: noStore })
}

function isScopedRegistryItem(value: unknown, agent: AgentRef): value is RegistryItem {
  if (!value || typeof value !== "object") return false
  const { key, lastSeenAt } = value as Partial<RegistryItem>
  return typeof key === "string" && isAgentKey(key, agent) && Number.isFinite(lastSeenAt)
}

async function scopedRegistry(env: Env, agent: AgentRef): Promise<Response> {
  const response = await settingsDo(env, `/conversations?agentPrefix=${encodeURIComponent(agentKeyPrefix(agent))}`)
  if (!response.ok) return unavailable()
  const { conversations } = await response.json() as { conversations?: unknown }
  if (!Array.isArray(conversations)) return unavailable()
  return Response.json({ conversations: conversations.filter(item => isScopedRegistryItem(item, agent)).map(registryItem) },
    { headers: noStore })
}

async function scopedUsage(env: Env, agent: AgentRef): Promise<Response> {
  const settings = env.SETTINGS.getByName(agentSettingsName(agent))
  const [usage, config] = await Promise.all([settings.fetch("https://settings/usage/today"), settings.fetch("https://settings/get")])
  if (!usage.ok || !config.ok) return unavailable()
  const [totals, { dailyBudgetUSD }] = await Promise.all([usage.json<Record<string, unknown>>(), config.json<{ dailyBudgetUSD?: number }>()])
  return Response.json({ ...totals, budgetUSD: dailyBudgetUSD ?? 0 }, { headers: noStore })
}

async function scopedPreferences(request: Request, env: Env, agent: AgentRef): Promise<Response> {
  if (request.method !== "GET" && request.method !== "PUT") return denied()
  const settings = env.SETTINGS.getByName(agentSettingsName(agent))
  const target = "https://settings/preferences"
  if (request.method === "GET") {
    const current = await settings.fetch(target)
    if (env.WORKSPACE_PINNED_STARTS !== "true") return current
    const response = new Response(current.body, current)
    response.headers.set(PINNED_STARTS_HEADER, "1")
    return response
  }
  // Never hold the agent's serialized Settings queue open for a client upload.
  const value = await readBoundedJsonResponse(new Response(request.body), 512 * 1024, 5000).catch(() => null)
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return Response.json({ error: "Send a JSON object up to 512 KiB." }, { status: 400, headers: noStore })
  }
  return saveWithLiveModel(env, agent, settings, value)
}

/** Only an explicitly allowed browser operation may reach the existing Work table. */
export async function browserWorkBoundary(request: Request, env: Env, url: URL, actor: AuthActor): Promise<Response | BrowserQuestionAccess | undefined> {
  if (actor.kind === "bearer") return undefined
  const operation = `${request.method} ${url.pathname}`
  try {
    const selection = await activeBrowserAgent(request, env, actor)
    if (selection instanceof Response) return selection
    if (operation === "GET /api/models") return undefined
    const { active: agent, agentScope } = selection
    if (!agent) return denied()
    if (url.pathname === "/api/agent/slack-access") return slackRoute(request, env, actor.userID, agent).catch(unavailable)
    if (url.pathname.startsWith("/api/workspace/")) return teamRoute(request, env, actor.userID, agent).catch(unavailable)
    const delegated = await delegatedAction(selection.role, operation, env, agent)
    if (delegated) return delegated
    const response = await scopedAction({ request, env, url, actor, agent, operation, agentScope })
    if (response) return response
    return questionAccess(actor, agent, selection.role)
  } catch { return unavailable() }
}

/** Work access alone cannot save project rules or overwrite agent credentials. */
function questionAccess(actor: BrowserActor, agent: AgentRef, role?: TeamRole): BrowserQuestionAccess {
  const home = actor.binding?.tenantID === agent.tenantID && actor.binding.agentID === agent.agentID
  return home || role === "owner" || role === "admin" ? "manager" : "work"
}

async function delegatedAction(role: string | undefined, operation: string, env: Env, agent: AgentRef) {
  if (role === "member" && memberRestricted(operation)) return denied()
  if (role !== "admin" || operation !== "GET /api/agent/name") return
  const row = await env.TENANCY?.prepare("SELECT name FROM agents WHERE id=?1 AND tenant_id=?2")
    .bind(agent.agentID, agent.tenantID).first<{ name: string }>()
  if (!row) return unavailable()
  return Response.json({ name: row.name, canRename: false, suggestionAvailable: false }, { headers: noStore })
}

function memberRestricted(operation: string) {
  const path = operation.slice(operation.indexOf(" ") + 1).split("/").filter(Boolean).join("/")
  return path.startsWith("api/agent/") || /^api\/conversations\/[^/]+\/workspace\/automation(?:\/|$)/.test(path)
}

function scopedAction({ request, env, url, actor, agent, operation, agentScope }: {
  request: Request; env: Env; url: URL; actor: BrowserActor; agent: AgentRef; operation: string; agentScope: string
}) {
  if (url.pathname === keyPath) return manageProviderKeys(request, env, actor, { agent, scope: agentScope }).catch(unavailable)
  if (/^\/api\/agent\/name(?:\/suggest)?$/.test(url.pathname)) return agentNameRoute(request, env, actor, agent)
  if (/^\/api\/conversations\/[^/]+\/workspace\/automation\/webhook$/.test(url.pathname)) {
    if (!matchesSelection(request, actor, agentScope)) return denied()
    return webhookManagement(request, env, agent, actor.userID).catch(unavailable)
  }
  if (operation === "GET /api/agent/automations") return agentAutomations(env, url, agent).catch(unavailable)
  if (url.pathname === AGENT_PREFERENCES_PATH) return scopedPreferences(request, env, agent).catch(unavailable)
  if (/^\/api\/agent\/(models|integrations)(\/|$)/.test(url.pathname)) {
    return agentProviderRoute(request, env, agent, JSON.stringify([actor.userID, actor.sessionID, agentScope])).catch(unavailable)
  }
  if (operation === "GET /api/conversations") return scopedRegistry(env, agent).catch(unavailable)
  if (operation === "GET /api/usage") return scopedUsage(env, agent).catch(unavailable)
  return authorizedWork(request, url, actor, agent)
}

function matchesSelection(request: Request, actor: BrowserActor, agentScope: string) {
  return request.headers.get("x-aboiteau-session-id") === actor.sessionID &&
    request.headers.get("x-aboiteau-agent-scope") === agentScope
}

function authorizedWork(request: Request, url: URL, actor: BrowserActor, agent: AgentRef) {
  const parts = url.pathname.split("/").filter(Boolean)
  if (!scopedConversation(request, parts, agent)) return denied()
  // A long-lived stream would outlive the access grant. Require a separately
  // authorized snapshot for every shared-agent reply update.
  if (parts[3] === "events" && actor.binding?.tenantID !== agent.tenantID) {
    return new Response(null, { status: 204, headers: noStore })
  }
  return undefined
}
