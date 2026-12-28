import { slackPolicyStoreBackend as backend } from "./blood/api-slack-policy-store"
import { accessResponse } from "./agent-access-grant"
import { sha256Hex } from "./control-auth"
import type { Env } from "./env"
import type { SlackPolicy } from "./slack-policy"
import { hasWorkspacePermission } from "./workspace-permissions"
import type { TeamRole } from "./workspace-team"
import type { TenancyDatabase } from "./tenancy"

type Environment = Pick<Env, "SLACK_ALLOWED_CHANNELS" | "SLACK_ALLOWED_USERS" | "SLACK_TEAM_ID">
type Binding = { id: string; created: number; teamID: string }
type Scope = { tenantID: string; agentID: string; teamID: string | null; created: number; tenantCreated: number }
type PolicyState = { policy: SlackPolicy; scope: Scope; channels: Binding[]; revision: string }

async function readScope(db: TenancyDatabase, tenantID: string, agentID: string) {
  const bound = await db.prepare(`SELECT a.id agentID,t.id tenantID,t.slack_team_id teamID,
      a.created_at created,t.created_at tenantCreated FROM agents a JOIN tenants t ON t.id=a.tenant_id
      WHERE a.id=?1 AND t.id=?2`).bind(agentID, tenantID).first<Scope>()
  if (!bound) throw new Error("Missing agent")
  const rows = await db.prepare(`SELECT channel_id id,created_at created,slack_team_id teamID FROM channel_bindings
    WHERE agent_id=?1 AND slack_team_id=?2 ORDER BY channel_id`).bind(agentID, bound.teamID).all<Binding>()
  return { bound, channels: rows.results }
}

interface Target { db: TenancyDatabase; storage: DurableObjectStorage; env: Environment; tenantID: string }
type Change = { role?: TeamRole; value?: unknown; internal?: boolean }

const plan = backend.slackPolicyPlan
const reply = ({ status, body }: { status: number; body: object }) => accessResponse(body, status)

// The deepest scalar is update.policy.channelIDs[0]. Bound nesting before
// encoding untrusted values and retain extra keys even when set to undefined.
function strictInput(value: unknown, depth = 3): unknown {
  if (typeof value === "string" || typeof value === "boolean") return value
  if (!depth || !value || typeof value !== "object") return null
  if (Array.isArray(value)) return value.map(item => strictInput(item, depth - 1))
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, strictInput(item, depth - 1)]))
}

export async function slackPolicyStore(target: Target, agentID: string, change: Change): Promise<Response> {
  const start = plan("key", { agentID })
  if (start.action === "reply") return reply(start)
  const { db, tenantID, storage } = target
  const { key } = start
  const saved = await storage.get<PolicyState>(key)
  const configured = Boolean(saved)
  const { internal, role } = change
  const load = plan("load", { configured, internal })
  if (load.action === "reply") return reply(load)
  const { bound, channels } = await readScope(db, tenantID, agentID)
  const { teamID } = bound
  if (!internal && !hasWorkspacePermission(role, "slack.manage")) return accessResponse({ role: "restricted" })
  const gate = plan("gate", { teamID, internal, role, policy: internal ? strictInput(saved?.policy) : undefined })
  if (gate.action === "reply") return reply(gate)
  const operator = gate.action === "operator" ? plan("operator", {
    teamID, ids: channels.map(c => c.id), allowedTeams: target.env.SLACK_TEAM_ID,
    userLimit: target.env.SLACK_ALLOWED_USERS !== undefined,
    allowedChannels: target.env.SLACK_ALLOWED_CHANNELS,
  }).operator : undefined

  return renderPolicy(storage, change, { bound, channels, saved, key, operator })
}

function policyView(change: Change, bound: Scope, channels: Binding[], saved?: PolicyState) {
  return plan("view", {
    internal: change.internal, teamID: bound.teamID, configured: Boolean(saved), channels, savedChannels: saved?.channels,
    scope: JSON.stringify(saved?.scope), bound: JSON.stringify(bound),
    mode: saved?.policy.mode, userIDs: saved?.policy.userIDs, write: change.value !== undefined,
  })
}

interface PolicyContext {
  bound: Scope
  channels: Binding[]
  saved?: PolicyState
  key: string
  operator?: object
}

async function renderPolicy(storage: DurableObjectStorage, change: Change, context: PolicyContext) {
  const { bound, channels, saved, key, operator } = context
  // The hash and scope comparison use the original JS property order and number encoding.
  const hash = (revision: string | undefined) =>
    sha256Hex(JSON.stringify([bound, channels, revision, operator]))
  const revision = operator ? await hash(saved?.revision) : undefined
  const view = policyView(change, bound, channels, saved)
  if (view.action === "reply") return reply(view)
  if (view.action === "badChannels") throw new TypeError("saved.channels.some is not a function")
  if (!operator) throw new Error("Unexpected Slack policy view")
  const initial = { ...operator, role: change.role, revision, configured: view.configured, policy: view.policy }
  if (view.action === "read") return accessResponse(initial)
  const update = plan("write", { value: strictInput(change.value), revision, ids: channels.map(c => c.id) })
  if (update.action === "reply") return reply(update)
  const next = crypto.randomUUID()
  const { policy, selected } = update
  await storage.put(key, { policy, scope: bound, channels: channels.filter((_, i) => selected.includes(i)), revision: next } satisfies PolicyState)
  return accessResponse({ ...initial, configured: true, policy, revision: await hash(next) })
}
