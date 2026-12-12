import { sha256Hex } from "./control-auth"
import { readBoundedJsonResponse } from "./http-json"
import { logEvent } from "./log"
import { validAgentRef, validTenantID, type AgentRef, type TenancyDatabase } from "./tenancy"
import { agentSettingsName, DEFAULT_AGENT, type SettingsEnv } from "./vault"

type Recipient = AgentRef & { userID: string }
type Candidate = Recipient & { slackTeamID: string }
type Grant = Candidate & { channelHash: string; channelCount: number }
type Action = "grant" | "revoke" | "invalidated"
interface RecordState {
  revision: string
  updatedAt: number | null
  grant: Grant | null
  fingerprint: string | null
}

const key = "browser-access"
const initial: RecordState = { revision: "initial", updatedAt: null, grant: null, fingerprint: null }
const grantURL = "https://settings/agent-access/grant"

export function accessResponse(value: object, status = 200) {
  return Response.json(value, { status, headers: { "cache-control": "private, no-store" } })
}

function receipt({ revision, updatedAt, grant }: RecordState) {
  return { revision, updatedAt, grant }
}

/** Never copy the email, auth headers or credential material into a receipt or log. */
async function commit(storage: DurableObjectStorage, current: RecordState, action: Action,
  next?: { grant: Grant; fingerprint: string }): Promise<RecordState> {
  const revision = crypto.randomUUID()
  const record = { revision, updatedAt: Date.now(), grant: next?.grant ?? null, fingerprint: next?.fingerprint ?? null }
  const event = { action, revision, previousRevision: current.revision }
  await storage.put({ [key]: record, [key + ":audit:" + revision]: { ...event, ...receipt(record) } })
  logEvent("tenancy.admin.browser-access", event)
  return record
}

const orderedMappings = `(SELECT json_group_array(json_array(slack_team_id, channel_id, created_at))
  FROM (SELECT slack_team_id, channel_id, created_at FROM channel_bindings
    WHERE agent_id = 'default' ORDER BY slack_team_id, channel_id))`

async function mappingSummary(channels: string) {
  const rows: [string, string, number][] = JSON.parse(channels)
  return { channelHash: await sha256Hex(JSON.stringify(rows)), channelCount: rows.length }
}

export async function readSlackMappings(db: TenancyDatabase) {
  const row = await db.prepare(`SELECT ${orderedMappings} AS channels`).bind().first<{ channels: string }>()
  if (!row) throw new Error("Slack mappings unavailable")
  return mappingSummary(row.channels)
}

interface IdentityRow {
  name: string; email: string; channels: string
  userCreated: number; tenantCreated: number; agentCreated: number; sharedCreated: number; targetCreated: number
}

/** Pin both sides to the verified rows, including their creation times. Neither a
 * recycled ID nor a new Slack team can inherit a previous grant. */
async function identity(db: TenancyDatabase, grant: Candidate) {
  const row = await db.prepare(`SELECT u.email, u.created_at AS userCreated,
      t.created_at AS tenantCreated, a.created_at AS agentCreated,
      shared.created_at AS sharedCreated, target.created_at AS targetCreated, target.name, ${orderedMappings} AS channels
    FROM "user" u JOIN tenants t ON t.owner_user_id = u.id JOIN agents a ON a.tenant_id = t.id
    JOIN tenants shared ON shared.id = 'default' JOIN agents target ON target.tenant_id = shared.id
    WHERE u.id = ?1 AND u.email_verified = 1 AND t.id = ?2 AND a.id = ?3
      AND t.slack_team_id IS NULL AND NOT EXISTS (SELECT 1 FROM tenants other WHERE other.owner_user_id = u.id AND other.id <> t.id)
      AND a.id = (SELECT id FROM agents WHERE tenant_id = t.id ORDER BY CASE WHEN id = 'default' THEN 0 ELSE 1 END, created_at, id LIMIT 1)
      AND target.id = 'default' AND shared.owner_user_id IS NULL AND shared.slack_team_id = ?4
      AND NOT EXISTS (SELECT 1 FROM channel_bindings WHERE agent_id = target.id AND slack_team_id <> ?4)`)
    .bind(grant.userID, grant.tenantID, grant.agentID, grant.slackTeamID)
    .first<IdentityRow>()
  if (!row) return null
  const mappings = await mappingSummary(row.channels)
  if (!mappings.channelCount) return null
  const pinned = [grant.userID, grant.tenantID, grant.agentID, grant.slackTeamID, mappings.channelHash,
    row.email, row.userCreated, row.tenantCreated, row.agentCreated, row.sharedCreated, row.targetCreated]
  return { email: row.email, name: row.name, mappings, fingerprint: await sha256Hex(JSON.stringify(pinned)) }
}

async function validated(storage: DurableObjectStorage, db: TenancyDatabase) {
  const current = (await storage.get<RecordState>(key)) ?? initial
  if (!current.grant) return { current }
  const verified = await identity(db, current.grant)
  if (verified && verified.fingerprint === current.fingerprint) return { current, name: verified.name }
  return { current: await commit(storage, current, "invalidated") }
}

function parseGrant(input: Record<string, unknown>): Candidate | null {
  const { tenantID, agentID, userID, slackTeamID } = input
  if (Object.keys(input).length !== 7 || typeof userID !== "string" || typeof slackTeamID !== "string") return null
  if (!/^[A-Za-z0-9_.:@-]{1,256}$/.test(userID) || !validTenantID(slackTeamID)) return null
  if (typeof tenantID !== "string" || typeof agentID !== "string" || !validAgentRef({ tenantID, agentID })) return null
  return { tenantID, agentID, userID, slackTeamID }
}

async function grantAccess(storage: DurableObjectStorage, db: TenancyDatabase, current: RecordState, body: Record<string, unknown>) {
  if (current.grant) return accessResponse({ error: "Revoke existing access first" }, 409)
  const candidate = parseGrant(body)
  if (!candidate || typeof body.channelHash !== "string" || typeof body.email !== "string" || !body.email) return accessResponse({ error: "Specify the exact recipient and Slack team" }, 400)
  const user = await identity(db, candidate)
  if (!user || user.email !== body.email || user.mappings.channelHash !== body.channelHash) {
    return accessResponse({ error: "Recipient, shared agent or Slack mapping mismatch" }, 409)
  }
  const grant = { ...candidate, ...user.mappings }
  const record = await commit(storage, current, "grant", { grant, fingerprint: user.fingerprint })
  return accessResponse(receipt(record))
}

function browserGrant(current: RecordState, body: Record<string, unknown>, name?: string) {
  const grant = current.grant
  const matches = grant && grant.userID === body.userID && grant.tenantID === body.tenantID && grant.agentID === body.agentID
  return accessResponse({ access: matches ? { name, revision: current.revision } : null })
}

/** The target Settings queue owns the sole grant. No overwrite or stale revocation. */
export async function grantStoreRoute(request: Request, storage: DurableObjectStorage, db: TenancyDatabase) {
  const { current, name } = await validated(storage, db)
  if (request.method === "GET") return accessResponse({ ...receipt(current), mappings: await readSlackMappings(db) })
  const body = await request.json<Record<string, unknown>>()
  if (request.method === "POST") return browserGrant(current, body, name)
  if (current.revision !== body.expectedRevision) return accessResponse({ error: "Grant revision changed" }, 409)
  if (request.method === "PUT") return grantAccess(storage, db, current, body)
  if (request.method !== "DELETE" || Object.keys(body).length !== 1) return accessResponse({ error: "Expected a revision" }, 400)
  return accessResponse(receipt(current.grant ? await commit(storage, current, "revoke") : current))
}

export async function readAgentGrant(env: SettingsEnv, { tenantID, agentID, userID }: Recipient) {
  const target = env.SETTINGS.getByName(agentSettingsName(DEFAULT_AGENT))
  const result = await target.fetch(grantURL, { method: "POST", body: JSON.stringify({ tenantID, agentID, userID }) })
  if (!result.ok) throw new Error("Agent grant unavailable")
  return (await result.json<{ access: { name: string; revision: string } | null }>()).access
}

/** Only the API bearer route can forward operator commands. POST is reserved for internal reads. */
export async function adminGrantRoute(request: Request, settings?: SettingsEnv["SETTINGS"]) {
  if (!settings) return accessResponse({ error: "Settings unavailable" }, 503)
  const { method } = request
  if (!["GET", "PUT", "DELETE"].includes(method)) return new Response(null, { status: 405 })
  const target = settings.getByName(agentSettingsName(DEFAULT_AGENT))
  if (method === "GET") return target.fetch(grantURL)
  const input = await readBoundedJsonResponse(new Response(request.body), 4096, 5000).catch(() => null)
  if (!input || typeof input !== "object" || Array.isArray(input)) return accessResponse({ error: "Expected a grant request" }, 400)
  return target.fetch(grantURL, { method, body: JSON.stringify(input) })
}
