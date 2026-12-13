import { z } from "zod"
import { accessResponse } from "./agent-access-grant"
import { sha256Hex } from "./control-auth"
import type { Env } from "./env"
import { slackActorVerdict } from "./slack-auth"
import type { SlackAccessView, SlackPolicy } from "./slack-policy"
import { hasWorkspacePermission } from "./workspace-permissions"
import type { TeamRole } from "./workspace-team"
import { validTenantID, type TenancyDatabase } from "./tenancy"

type Environment = Pick<Env, "SLACK_ALLOWED_CHANNELS" | "SLACK_ALLOWED_USERS" | "SLACK_TEAM_ID">
type Binding = { id: string; created: number; teamID: string }
type Scope = { tenantID: string; agentID: string; teamID: string | null; created: number; tenantCreated: number }
type PolicyState = { policy: SlackPolicy; scope: Scope; channels: Binding[]; revision: string }

const exact = z.strictObject({
  mode: z.enum(["members", "selected", "disabled"]),
  channelIDs: z.array(z.string().regex(/^[CDG][A-Z0-9]{1,31}$/)).max(100),
  userIDs: z.array(z.string().regex(/^[UW][A-Z0-9]{1,31}$/)).max(100),
  allowDMs: z.boolean(),
})
const update = z.strictObject({ expectedRevision: z.string(), policy: exact })
const dm = (id: string) => id.startsWith("D")
const rejected = () => accessResponse({ error: "Slack access unavailable" }, 403)
const unique = (values: string[]) => new Set(values).size === values.length
const mismatch = () => accessResponse({ error: "Reload the Slack channels and review your selections." }, 409)

function allowedPolicy(policy: SlackPolicy, channels: Binding[]) {
  const { channelIDs, userIDs, allowDMs, mode } = policy
  if (!unique(userIDs) || !unique(channelIDs)) return false
  if ((mode === "selected") !== (userIDs.length > 0)) return false
  if ((mode === "disabled") !== (channelIDs.length === 0)) return false
  return allowDMs === channelIDs.some(dm) && channelIDs.every(id => channels.some(c => c.id === id))
}

async function readScope(db: TenancyDatabase, tenantID: string, agentID: string) {
  const bound = await db.prepare(`SELECT a.id agentID,t.id tenantID,t.slack_team_id teamID,
      a.created_at created,t.created_at tenantCreated FROM agents a JOIN tenants t ON t.id=a.tenant_id
      WHERE a.id=?1 AND t.id=?2`).bind(agentID, tenantID).first<Scope>()
  if (!bound) throw new Error("Missing agent")
  const rows = await db.prepare(`SELECT channel_id id,created_at created,slack_team_id teamID FROM channel_bindings
    WHERE agent_id=?1 AND slack_team_id=?2 ORDER BY channel_id`).bind(agentID, bound.teamID).all<Binding>()
  return { bound, channels: rows.results }
}

function isCurrent(row: Binding, saved: PolicyState) {
  return saved.channels.some(c => c.id === row.id && c.created === row.created && c.teamID === row.teamID)
}

function policyView(saved: PolicyState | undefined, bindings: Binding[]): SlackPolicy {
  const channelIDs = bindings.filter(channel => !saved || isCurrent(channel, saved)).map(c => c.id)
  return { mode: saved?.policy.mode ?? "members", userIDs: saved?.policy.userIDs ?? [], channelIDs, allowDMs: channelIDs.some(dm) }
}

function operatorView(env: Environment, bindings: Binding[], teamID: string) {
  const teamAllowed = slackActorVerdict({ teamId: teamID, allowedTeams: env.SLACK_TEAM_ID }) === "allow"
  return { teamID, teamAllowed, userLimit: env.SLACK_ALLOWED_USERS !== undefined, channels: bindings.map(({ id }) => ({
    id, dm: dm(id), allowed: slackActorVerdict({ channelId: id, allowedChannels: env.SLACK_ALLOWED_CHANNELS }) === "allow",
  })) }
}

interface Target { db: TenancyDatabase; storage: DurableObjectStorage; env: Environment; tenantID: string }
type Change = { role?: TeamRole; value?: unknown; internal?: boolean }

export async function slackPolicyStore(target: Target, agentID: string, change: Change): Promise<Response> {
  if (!validTenantID(agentID)) return rejected()
  const { db, tenantID, storage } = target
  const key = "slack-policy:" + agentID
  const saved = await storage.get<PolicyState>(key)
  // The caller has already proved the current binding. Existing channels
  // retain their admission behavior until a deliberate first save.
  if (!saved && change.internal) return accessResponse({ policy: null })
  const { bound, channels } = await readScope(db, tenantID, agentID)
  if (change.internal) return checkSaved(bound, channels, saved)
  return browserPolicy(target, change, { bound, channels, saved, key })
}

function checkSaved(bound: Scope, channels: Binding[], saved?: PolicyState) {
  if (!saved || !bound.teamID || !exact.safeParse(saved.policy).success) return rejected()
  if (JSON.stringify(saved.scope) !== JSON.stringify(bound)) return mismatch()
  return accessResponse({ teamID: bound.teamID, bindings: channels.map(c => c.id), policy: policyView(saved, channels) })
}

function managesSlack(role: TeamRole | undefined): role is "owner" | "admin" {
  return hasWorkspacePermission(role, "slack.manage")
}

async function browserPolicy(target: Target, change: Change,
  { bound, channels, saved, key }: { bound: Scope; channels: Binding[]; saved?: PolicyState; key: string }) {
  if (!managesSlack(change.role)) return accessResponse({ role: "restricted" })
  if (!bound.teamID) return accessResponse({ role: "unlinked" })
  const operator = operatorView(target.env, channels, bound.teamID)
  const revision = await sha256Hex(JSON.stringify([bound, channels, saved?.revision, operator]))
  const current = saved && JSON.stringify(saved.scope) !== JSON.stringify(bound) ? [] : channels
  const initial: SlackAccessView = { ...operator, role: change.role, revision, configured: Boolean(saved), policy: policyView(saved, current) }
  if (change.value === undefined) return accessResponse(initial)
  return writePolicy(target, { key, bound, channels, initial }, change.value)
}

async function writePolicy({ storage }: Target, view: {key: string; bound: Scope; channels: Binding[]; initial: Extract<SlackAccessView, { policy: SlackPolicy }>}, value: unknown) {
  const { key, bound, channels, initial } = view
  const input = update.safeParse(value)
  if (!input.success || !allowedPolicy(input.data.policy, channels)) return accessResponse({ error: "Invalid Slack policy" }, 400)
  if (input.data.expectedRevision !== initial.revision) return mismatch()
  const revision = crypto.randomUUID()
  const policy = input.data.policy
  await storage.put(key, { policy, scope: bound, channels: channels.filter(c => policy.channelIDs.includes(c.id)), revision } satisfies PolicyState)
  const { role: _role, configured: _configured, revision: _revision, policy: _policy, ...operator } = initial
  const next = await sha256Hex(JSON.stringify([bound, channels, revision, operator]))
  return accessResponse({ ...initial, configured: true, policy, revision: next })
}
