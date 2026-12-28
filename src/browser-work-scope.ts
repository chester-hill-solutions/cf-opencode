import { githubCodePath, githubStartPath } from "./agent-github-contract"
import { githubConsentDecisionPath, githubConsentPath } from "./agent-credential-consent"
import { agentCredentialConsentRoute } from "./agent-credential-consent-route"
import { objectiveRoute } from "./objective-route"
import { recentRequestRoute } from "./recent-request-route"
import { agentGithub, githubConnectionPath, githubPermission } from "./agent-github"
import { browserAccess } from "./blood/api-browser-agent-access"
import { browserWork as work } from "./blood/api-browser-work-scope"
import { keyPath, manageProviderKeys } from "./provider-channel/keys"
import { teamRoute, slackRoute } from "./workspace-team-route"
import { agentNameRoute } from "./agent-name-route"
import { agentAutomations } from "./agent-automations"
import { webhookManagement } from "./automation-webhook-route"
import { agentProviderRoute, saveWithLiveModel } from "./agent-provider-route"
import { workspaceRequest, type WorkspaceRequest } from "./workspace-request"
import { authorizeWorkspace, can, type AuthorizedWorkspace } from "./workspace-authorization"
import type { AuthActor } from "./auth-session"
import { AGENT_PREFERENCES_PATH, PINNED_STARTS_HEADER } from "./agent-preferences"
import type { BrowserQuestionAccess } from "./questions"
import { isBranchConversation, KEY_PATTERN, safeDecode } from "./conversation-key"
import type { Env } from "./env"
import { readBoundedJsonResponse } from "./http-json"
import { agentKeyPrefix, parseConversationKey, type AgentRef } from "./tenancy"
import { agentSettingsName } from "./vault"
import { branchReference, parseWorkspaceRepositoryBinding } from "./workspace-repository"
import { settingsDo } from "./worker-routes"
import { limitsRoute } from "./quota-limits-route"

type BrowserActor = Extract<AuthActor, { kind: "session" }>
const recentOperation = "GET /api/recent-requests"
const limitsOperation = "GET /api/limits"
const { headers: noStore, sessionHeader, scopeHeader } = browserAccess.controls
const plans = work.controls
function failure({ error, status }: typeof plans.denied) {
  return Response.json({ error }, { status, headers: noStore })
}
const unavailable = () => failure(plans.unavailable)
const denied = () => failure(plans.denied)

const browserPaths: Readonly<Record<string, readonly RegExp[]>> = {
  GET: [
    /^$/, /^(?:context|events|questions)$/, /^turns(?:\/[^/]+(?:\/reply)?)?$/,
    /^workspace\/(?:profile|discard|repository|preflight|sync|publish|automation)$/,
    /^workspace\/review(?:\/(?:changes|patch|summary|source-checkpoint\/patch))?$/,
  ],
  POST: [
    /^messages(?:\/replay)?$/, /^questions\/[^/]+$/, /^turns\/[^/]+\/cancel$/,
    /^workspace\/(?:checks|discard|sync|publish|review\/(?:restore|github-ci))$/,
    /^workspace\/automation\/(?:preview|run|github\/preview|slack-destination\/verify)$/,
  ],
  DELETE: [/^workspace\/automation$/],
  PUT: [/^workspace\/(?:automation|profile|repository|sync)$/],
}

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

async function scopedPreferences(request: Request, env: Env, { agent, features }: WorkspaceRequest): Promise<Response> {
  if (request.method !== "GET" && request.method !== "PUT") return denied()
  const settings = env.SETTINGS.getByName(agentSettingsName(agent))
  const target = "https://settings/preferences"
  if (request.method === "GET") {
    const current = await settings.fetch(target)
    if (!features.pinnedStarts) return current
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
export async function browserWorkBoundary(request: Request, env: Env, url: URL, actor: AuthActor): Promise<Response | BrowserQuestionAccess | undefined> {
  if (actor.kind !== "session") return request.method + " " + url.pathname === recentOperation ? denied() : undefined
  try {
    const workspace = await authorizeWorkspace(request, env, actor)
    if (workspace instanceof Response) return workspace
    return await browserWorkspaceAction(request, env, url, { actor, workspace: workspaceRequest(env, workspace) })
  } catch { return unavailable() }
}

type BrowserScope = { actor: BrowserActor; workspace: WorkspaceRequest }

function slackAccessAction(request: Request, env: Env, url: URL, { actor, workspace }: BrowserScope): Promise<Response> | Response | undefined {
  if (url.pathname !== "/api/agent/slack-access") return undefined
  if (!can(workspace, "slack.manage")) return request.method === "GET"
    ? Response.json({ role: "restricted" }, { headers: noStore }) : denied()
  return slackRoute(request, env, actor.userID, workspace.agent)
}

function quotaReadAction(request: Request, env: Env, url: URL, scope: BrowserScope): Promise<Response> | undefined {
  const operation = request.method + " " + url.pathname
  if (operation !== "GET /api/usage" && operation !== limitsOperation) return undefined
  if (!can(scope.workspace, "usage.read")) return Promise.resolve(denied())
  return operation === limitsOperation
    ? limitsRoute(env, url, scope.actor)
    : scope.workspace.pricing.usage(url)
}

function browserWorkspaceAction(request: Request, env: Env, url: URL, scope: BrowserScope) {
  const { actor, workspace } = scope
  const { agent } = workspace
  const operation = request.method + " " + url.pathname
  if (operation === "GET /api/models") return undefined
  const slack = slackAccessAction(request, env, url, scope)
  if (slack) return slack
  // Invitations and team edits are authorized in the serialized directory.
  // A recipient can preview and join without already being a member.
  if (url.pathname.startsWith("/api/workspace/")) return teamRoute(request, env, actor.userID, agent)
  if (operation === "GET /api/conversations") return can(workspace, "work.use") ? scopedRegistry(env, agent) : denied()
  const quota = quotaReadAction(request, env, url, scope)
  if (quota) return quota
  return scopedAction({ request, env, url, actor, workspace, operation })
}

async function adminName(env: Env, agent: AgentRef) {
  const row = await env.TENANCY?.prepare("SELECT name FROM agents WHERE id=?1 AND tenant_id=?2")
    .bind(agent.agentID, agent.tenantID).first<{ name: string }>()
  if (!row) return unavailable()
  return Response.json({ name: row.name, ...plans.admin }, { headers: noStore })
}

function scopedAction({ request, env, url, actor, workspace, operation }: {
  request: Request; env: Env; url: URL; actor: BrowserActor; workspace: WorkspaceRequest; operation: string
}) {
  const { agent, agentScope } = workspace
  if (url.pathname === keyPath) {
    if (!can(workspace, "provider-keys.manage")) return denied()
    return manageProviderKeys(request, env, actor, { agent, scope: agentScope })
  }
  if (/^\/api\/conversations\/[^/]+\/workspace\/automation\/webhook$/.test(url.pathname)) {
    if (!can(workspace, "webhooks.manage") || !matchesSelection(request, actor, agentScope)) return denied()
    return webhookManagement(request, env, agent, actor.userID)
  }
  if (operation === "GET /api/agent/automations") {
    return can(workspace, "automations.manage") ? agentAutomations(env, url, agent) : denied()
  }
  if (url.pathname.startsWith("/api/agent/")) return settingsAction(request, env, actor, workspace)
  return workAction(request, env, url, { actor, workspace })
}

function workAction(request: Request, env: Env, url: URL, { actor, workspace }: { actor: BrowserActor; workspace: AuthorizedWorkspace }) {
  const { agent, agentScope } = workspace
  if (request.method + " " + url.pathname === recentOperation) {
    if (!can(workspace, "work.use") || !matchesSelection(request, actor, agentScope)) return denied()
    return recentRequestRoute(request, env, { actor, workspace })
  }
  if (url.pathname.startsWith("/api/objectives/")) {
    if (!can(workspace, "work.use") || !matchesSelection(request, actor, agentScope)) return denied()
    return objectiveRoute(request, env, agent, { userID: actor.userID, owner: workspace.role === "owner" })
  }
  return authorizedWork(request, url, actor, workspace)
}

function settingsAction(request: Request, env: Env, actor: BrowserActor, workspace: WorkspaceRequest) {
  const { agent, role } = workspace
  const { pathname } = new URL(request.url)
  if (githubOperation(pathname, request.method)) return githubAction(request, env, actor, workspace)
  if (/^\/api\/agent\/(models|integrations)(\/|$)/.test(pathname)) return providerAction(request, env, actor, workspace)
  if (!can(workspace, "agent.configure")) return denied()
  if (pathname === "/api/agent/name" && request.method === "GET") {
    return role === "admin" ? adminName(env, agent) : agentNameRoute(request, env, actor, workspace)
  }
  if (/^\/api\/agent\/name(?:\/suggest)?$/.test(pathname)) {
    return can(workspace, "agent.rename") ? agentNameRoute(request, env, actor, workspace) : denied()
  }
  if (pathname === AGENT_PREFERENCES_PATH) return scopedPreferences(request, env, workspace)
  return denied()
}

function providerAction(request: Request, env: Env, actor: BrowserActor, workspace: AuthorizedWorkspace) {
  const { agent, agentScope } = workspace
  if (!can(workspace, request.method === "GET" ? "providers.read" : "providers.manage")) return denied()
  return agentProviderRoute(request, env, agent, JSON.stringify([actor.userID, actor.sessionID, agentScope]))
}

function matchesSelection(request: Request, actor: BrowserActor, agentScope: string) {
  const session = request.headers.get(sessionHeader) === actor.sessionID
  return work.selected(session, session && request.headers.get(scopeHeader) === agentScope)
}

function authorizedWork(request: Request, url: URL, actor: BrowserActor, workspace: AuthorizedWorkspace): Response | BrowserQuestionAccess {
  const { agent } = workspace
  const parts = url.pathname.split("/").filter(Boolean)
  if (!scopedConversation(request, parts, agent)) return denied()
  const automation = parts[3] === "workspace" && parts[4] === "automation"
  if (!can(workspace, automation ? "automations.manage" : "work.use")) return denied()
  // A long-lived stream would outlive the access grant. Require a separately
  // authorized snapshot for every shared-agent reply update.
  if (parts[3] === "events" && actor.binding?.tenantID !== agent.tenantID) {
    return new Response(null, { status: plans.snapshot, headers: noStore })
  }
  return can(workspace, "approvals.persist") ? "manager" : "work"
}

function githubConsentOperation(pathname: string, method: string) {
  return (pathname === githubConsentPath && method === "GET") || (pathname === githubConsentDecisionPath && method === "POST")
}

function githubOperation(pathname: string, method: string) {
  return pathname === githubConnectionPath || pathname === githubCodePath || (method === "POST" && pathname === githubStartPath) ||
    githubConsentOperation(pathname, method)
}

function githubAction(request: Request, env: Env, actor: BrowserActor, workspace: AuthorizedWorkspace) {
  if (!["GET", "POST", "PUT", "PATCH", "DELETE"].includes(request.method)) return denied()
  const pathname = new URL(request.url).pathname
  if (githubConsentOperation(pathname, request.method)) {
    return matchesSelection(request, actor, workspace.agentScope) ? agentCredentialConsentRoute(request, env, actor, workspace) : denied()
  }
  const permission = githubPermission(pathname === githubStartPath ? "START" : request.method, pathname === githubCodePath ? "code" : "metadata")
  if (!permission || !can(workspace, permission) || !matchesSelection(request, actor, workspace.agentScope)) return denied()
  return agentGithub(request, env, actor, workspace)
}
