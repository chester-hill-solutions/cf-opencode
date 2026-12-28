import { agentAccess, Purpose, Reads, type SwitchFailure } from "./blood/api-agent-access"
import { teamOptions } from "./workspace-team-route"
import type { TeamRole } from "./workspace-team"
import type { AuthActor, AuthBinding } from "./auth-session"
import { readBoundedJsonResponse } from "./http-json"
import type { AgentRef, TenancyDatabase } from "./tenancy"
import { agentSettingsName, type SettingsEnv } from "./vault"
import { accessResponse, readAgentGrant } from "./agent-access-grant"
import { choiceURL, type AgentChoice } from "./agent-access-store"

type AccessEnv = SettingsEnv & { TENANCY?: TenancyDatabase }
interface AgentOption extends AgentRef { role: TeamRole; workspaceName?: string; name: string; personal: boolean; slack: boolean }
export interface AgentAccess {
  agents: AgentOption[]
  agentScope: string
  active: AgentRef | null
}

async function verifiedHome(db: TenancyDatabase, home: AuthBinding): Promise<AgentOption | null> {
  const row = await db.prepare(`SELECT a.name, t.name AS workspaceName, t.slack_team_id FROM agents a JOIN tenants t ON a.tenant_id = t.id
    JOIN "user" u ON t.owner_user_id = u.id
    WHERE t.id = ?1 AND a.id = ?2 AND u.id = ?3 AND u.email_verified = 1`)
    .bind(home.tenantID, home.agentID, home.userID).first<{ name: string; workspaceName: string; slack_team_id: string | null }>()
  return row && agentAccess.personal(home, row)
}

async function selected(env: SettingsEnv, home: AuthBinding) {
  const settings = env.SETTINGS.getByName(agentSettingsName(home))
  const result = await settings.fetch(choiceURL(home.sessionID))
  if (!result.ok) throw new Error("Agent selection unavailable")
  const choice = await result.json<AgentChoice>()
  if (!agentAccess.selection(choice, home)) throw new Error("Invalid agent selection")
  return choice
}

function grantRead(env: AccessEnv, home: AuthBinding, reads: Reads) {
  if (reads === Reads.None || reads === Reads.Selected) return null
  const grant = readAgentGrant(env, home)
  return reads === Reads.Optional ? grant.catch(() => null) : grant
}

async function resolve(env: AccessEnv, actor: AuthActor, purpose: Purpose, target?: AgentRef) {
  const home = agentAccess.binding(actor)
  if (!home || !env.TENANCY) return agentAccess.empty()
  const [personal, choice] = await Promise.all([verifiedHome(env.TENANCY, home), selected(env, home)])
  const reads = agentAccess.reads(purpose, !!personal, choice)
  if (!personal) return agentAccess.empty(choice.agentScope)
  const selector = reads === Reads.Selected || reads === Reads.SelectedGrant ? choice.grantRevision : undefined
  const [grant, options] = await Promise.all([
    grantRead(env, home, reads),
    reads === Reads.None ? [] : teamOptions({ SETTINGS: env.SETTINGS, TENANCY: env.TENANCY }, home.userID, selector),
  ])
  const resolved = agentAccess.resolve({ grant, options, choice, personal, target })
  const { active } = resolved
  const role = active ? resolved.agents.find(option => option.tenantID === active.tenantID && option.agentID === active.agentID)?.role : undefined
  return { ...resolved, role }
}

/** The login remains bound to its personal agent for revocation, even while using a grant. */
export async function getAgentAccess(env: AccessEnv, actor: AuthActor): Promise<AgentAccess> {
  return agentAccess.session(await resolve(env, actor, Purpose.Session))
}

/** Personal Work requests do not depend on another tenant's Settings queue. */
export async function getActiveAccess(env: AccessEnv, actor: AuthActor): Promise<Pick<AgentAccess, "active" | "agentScope"> & { role?: TeamRole }> {
  return agentAccess.active(await resolve(env, actor, Purpose.Active))
}

function failure(code: SwitchFailure) {
  const { body, status } = agentAccess.failure(code)
  return accessResponse(body, status)
}

/** Called only after the ordinary browser session, trusted Origin and CSRF checks. */
export async function switchAgent(request: Request, env: AccessEnv, actor: AuthActor): Promise<Response> {
  const home = agentAccess.binding(actor)
  if (agentAccess.start(!!home, request.method) === -1 || !home) return failure(-1)
  const body = await readBoundedJsonResponse(new Response(request.body), 1024, 5000).catch(() => null)
  const destination = agentAccess.destination(body, home)
  if (!destination) return failure(-2)
  const value = await resolve(env, actor, destination.purpose, destination.target)
  const session = request.headers.get("x-aboiteau-session-id") === home.sessionID
  const scope = session && request.headers.get("x-aboiteau-agent-scope") === value.agentScope
  const write = agentAccess.commit({ session, scope }, value, destination.target, home.userID)
  if (typeof write === "number") return failure(write)
  const settings = env.SETTINGS.getByName(agentSettingsName(home))
  return settings.fetch(choiceURL(home.sessionID), { method: "POST", body: JSON.stringify(write) })
}
