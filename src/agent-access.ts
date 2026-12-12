import type { AuthActor, AuthBinding } from "./auth-session"
import { readBoundedJsonResponse } from "./http-json"
import { validAgentRef, type AgentRef, type TenancyDatabase } from "./tenancy"
import { agentSettingsName, DEFAULT_AGENT, type SettingsEnv } from "./vault"
import { accessResponse, readAgentGrant } from "./agent-access-grant"
import { choiceURL, type AgentChoice } from "./agent-access-store"

type AccessEnv = SettingsEnv & { TENANCY?: TenancyDatabase }
type Browser = Extract<AuthActor, { kind: "session" }>
interface AgentOption extends AgentRef { name: string; personal: boolean; slack: boolean }
export interface AgentAccess {
  agents: AgentOption[]
  agentScope: string
  active: AgentRef | null
}

const empty: AgentAccess = { agents: [], agentScope: "initial", active: null }

function homeBinding(actor: Browser): AuthBinding | undefined {
  const home = actor.binding
  if (!home || home.revokedAt || home.userID !== actor.userID || home.sessionID !== actor.sessionID) return
  return validAgentRef(home) ? home : undefined
}

function matches(a: AgentRef, b: AgentRef) {
  return a.tenantID === b.tenantID && a.agentID === b.agentID
}

async function verifiedHome(db: TenancyDatabase, home: AuthBinding): Promise<AgentOption | null> {
  const row = await db.prepare(`SELECT a.name, t.slack_team_id FROM agents a JOIN tenants t ON a.tenant_id = t.id
    JOIN "user" u ON t.owner_user_id = u.id
    WHERE t.id = ?1 AND a.id = ?2 AND u.id = ?3 AND u.email_verified = 1`)
    .bind(home.tenantID, home.agentID, home.userID).first<{ name: string; slack_team_id: string | null }>()
  return row && { tenantID: home.tenantID, agentID: home.agentID, name: row.name, slack: Boolean(row.slack_team_id), personal: true }
}

async function selected(env: SettingsEnv, home: AuthBinding) {
  const settings = env.SETTINGS.getByName(agentSettingsName(home))
  const result = await settings.fetch(choiceURL(home.sessionID))
  if (!result.ok) throw new Error("Agent selection unavailable")
  const choice = await result.json<AgentChoice>()
  if (!choice.agentScope || (choice.userID && choice.userID !== home.userID)) throw new Error("Invalid agent selection")
  return choice
}

function activeAgent(home: AgentRef, choice: AgentChoice, revision?: string) {
  if (choice.grantRevision === null) return { tenantID: home.tenantID, agentID: home.agentID }
  return choice.grantRevision === revision ? DEFAULT_AGENT : null
}

type Purpose = "session" | "active" | "home" | "shared"

function currentGrant(env: AccessEnv, home: AuthBinding, choice: AgentChoice, purpose: Purpose) {
  if (purpose === "home" || (purpose === "active" && choice.grantRevision === null)) return null
  const grant = readAgentGrant(env, home)
  // A broken shared store can hide a choice, but must never strand a personal
  // account or activate either agent on behalf of a previously shared session.
  return purpose === "session" ? grant.catch(() => null) : grant
}

async function resolve(env: AccessEnv, actor: AuthActor, purpose: Purpose): Promise<AgentAccess & { grantRevision?: string }> {
  const home = actor.kind === "session" && homeBinding(actor)
  if (!home || !env.TENANCY) return empty
  const [personal, choice] = await Promise.all([verifiedHome(env.TENANCY, home), selected(env, home)])
  const { agentScope } = choice
  const grant = await currentGrant(env, home, choice, purpose)
  if (!personal) return { ...empty, agentScope }
  const agents = [personal]
  if (grant) agents.push({ ...DEFAULT_AGENT, name: grant.name, personal: false, slack: true })
  const active = activeAgent(personal, choice, grant?.revision)
  return { active, agents, agentScope, grantRevision: grant?.revision }
}

/** The login remains bound to its personal agent for revocation, even while using a grant. */
export async function getAgentAccess(env: AccessEnv, actor: AuthActor): Promise<AgentAccess> {
  const { active, agents, agentScope } = await resolve(env, actor, "session")
  return { active, agents, agentScope }
}

/** Personal Work requests do not depend on another tenant's Settings queue. */
export async function getActiveAccess(env: AccessEnv, actor: AuthActor): Promise<Pick<AgentAccess, "active" | "agentScope">> {
  const { active, agentScope } = await resolve(env, actor, "active")
  return { active, agentScope }
}

async function destination(request: Request): Promise<AgentRef | undefined> {
  const body = await readBoundedJsonResponse(new Response(request.body), 1024, 5000).catch(() => null)
  if (!body || typeof body !== "object" || Object.keys(body).length !== 2) return
  if (!("tenantID" in body) || !("agentID" in body) || typeof body.tenantID !== "string" || typeof body.agentID !== "string") return
  return { tenantID: body.tenantID, agentID: body.agentID }
}

/** Called only after the ordinary browser session, trusted Origin and CSRF checks. */
export async function switchAgent(request: Request, env: AccessEnv, actor: AuthActor): Promise<Response> {
  const home = actor.kind === "session" && homeBinding(actor)
  if (!home || request.method !== "POST") return accessResponse({ error: "Browser session required" }, 403)
  const target = await destination(request)
  if (!target) return accessResponse({ error: "Choose an agent" }, 400)
  const { agents, agentScope, grantRevision } = await resolve(env, actor, matches(home, target) ? "home" : "shared")
  if (request.headers.get("x-aboiteau-session-id") !== home.sessionID || request.headers.get("x-aboiteau-agent-scope") !== agentScope) {
    return accessResponse({ code: "agent_scope_changed", error: "Reload the active agent" }, 409)
  }
  const allowed = agents.find(agent => matches(agent, target))
  if (!allowed) return accessResponse({ error: "Agent unavailable" }, 403)
  const settings = env.SETTINGS.getByName(agentSettingsName(home))
  return settings.fetch(choiceURL(home.sessionID), { method: "POST", body: JSON.stringify({
    userID: home.userID, agentScope, grantRevision: allowed.personal ? null : grantRevision,
  }) })
}
