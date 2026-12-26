import { accessGrant, grantLayout, GrantStep, project, type Candidate, type Grant, type Recipient } from "./blood/api-agent-access-grant"
import { sha256Hex } from "./control-auth"
import { readBoundedJsonResponse } from "./http-json"
import { logEvent } from "./log"
import type { TenancyDatabase } from "./tenancy"
import { agentSettingsName, DEFAULT_AGENT, type SettingsEnv } from "./vault"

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

function failure(code: GrantStep) {
  const { error, status } = accessGrant.failure(code)
  return error === null ? new Response(null, { status }) : accessResponse({ error }, status)
}

function receipt(record: RecordState) {
  return project(record, grantLayout().receipt)
}

/** Never copy the email, auth headers or credential material into a receipt or log. */
async function commit(storage: DurableObjectStorage, current: RecordState, action: Action,
  next?: { grant: Grant; fingerprint: string }): Promise<RecordState> {
  const revision = crypto.randomUUID()
  const record = { revision, updatedAt: Date.now(), grant: next?.grant ?? null, fingerprint: next?.fingerprint ?? null }
  const event = project({ action, revision, previousRevision: current.revision }, grantLayout().event)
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
  if (!accessGrant.mapped(mappings.channelCount)) return null
  const fields = { ...grant, ...row, ...mappings }
  const pinned = grantLayout().pin.map(field => fields[field])
  return { email: row.email, name: row.name, mappings, fingerprint: await sha256Hex(JSON.stringify(pinned)) }
}

async function validated(storage: DurableObjectStorage, db: TenancyDatabase) {
  const current = (await storage.get<RecordState>(key)) ?? initial
  if (accessGrant.freshness(!!current.grant) === GrantStep.Ready || !current.grant) return { current }
  const verified = await identity(db, current.grant)
  const step = accessGrant.freshness(true, true, !!verified, verified?.fingerprint === current.fingerprint)
  if (step === GrantStep.Ready) return { current, name: verified?.name }
  return { current: await commit(storage, current, "invalidated") }
}

async function grantAccess(storage: DurableObjectStorage, db: TenancyDatabase, current: RecordState, body: Record<string, unknown>) {
  const candidate = accessGrant.candidate(body)
  if (!candidate) return failure(GrantStep.Invalid)
  const user = await identity(db, candidate)
  const step = accessGrant.verified(!!user, user?.email === body.email, user?.mappings.channelHash === body.channelHash)
  if (step !== GrantStep.Grant || !user) return failure(GrantStep.Mismatch)
  const grant = project({ ...candidate, ...user.mappings }, grantLayout().grant)
  const record = await commit(storage, current, "grant", { grant, fingerprint: user.fingerprint })
  return accessResponse(receipt(record))
}

/** The target Settings queue owns the sole grant. No overwrite or stale revocation. */
export async function grantStoreRoute(request: Request, storage: DurableObjectStorage, db: TenancyDatabase) {
  const { current, name } = await validated(storage, db)
  const method = accessGrant.store(request.method)
  if (method === GrantStep.Read) return accessResponse({ ...receipt(current), mappings: await readSlackMappings(db) })
  const body = await request.json<Record<string, unknown>>()
  if (method === GrantStep.Browser) {
    const matches = accessGrant.browser(current.grant, body)
    return accessResponse({ access: matches ? project({ name, revision: current.revision }, grantLayout().access) : null })
  }
  const step = accessGrant.mutation(method, current.revision === body.expectedRevision, !!current.grant, Object.keys(body).length)
  switch (step) {
    case GrantStep.Verify: return grantAccess(storage, db, current, body)
    case GrantStep.Revoke: return accessResponse(receipt(await commit(storage, current, "revoke")))
    case GrantStep.Receipt: return accessResponse(receipt(current))
    default: return failure(step)
  }
}

export async function readAgentGrant(env: SettingsEnv, recipient: Recipient) {
  const target = env.SETTINGS.getByName(agentSettingsName(DEFAULT_AGENT))
  const result = await target.fetch(grantURL, { method: "POST", body: JSON.stringify(project(recipient, grantLayout().recipient)) })
  if (!result.ok) throw new Error("Agent grant unavailable")
  return (await result.json<{ access: { name: string; revision: string } | null }>()).access
}

/** Only the API bearer route can forward operator commands. POST is reserved for internal reads. */
export async function adminGrantRoute(request: Request, settings?: SettingsEnv["SETTINGS"]) {
  const { method } = request
  const step = accessGrant.admin(method, !!settings)
  if (!settings || step === GrantStep.Unavailable || step === GrantStep.Method) return failure(step)
  const target = settings.getByName(agentSettingsName(DEFAULT_AGENT))
  if (step === GrantStep.Read) return target.fetch(grantURL)
  const input = await readBoundedJsonResponse(new Response(request.body), 4096, 5000).catch(() => null)
  const forward = accessGrant.forward(input)
  if (forward !== GrantStep.Forward) return failure(forward)
  return target.fetch(grantURL, { method, body: JSON.stringify(input) })
}
