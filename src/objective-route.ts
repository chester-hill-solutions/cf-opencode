import { z } from "zod"
import { objectiveDecisionPacket } from "./objective-acceptance"
import { sha256Hex } from "./control-auth"
import type { Env } from "./env"
import {
  objectiveID, objectiveRevision, objectiveRevisionLimit, objectiveWrite,
  type ObjectiveRecord, type ObjectiveRevision, type ObjectiveWrite,
} from "./objective-record"
import type { AgentRef } from "./tenancy"
import { agentSettingsName, settingsAgent } from "./vault"

const headers = { "cache-control": "private, no-store" }
const error = (status: number, message: string) => Response.json({ error: message }, { status, headers })
const unavailable = () => error(503, "Objective unavailable. Reload before retrying.")
const conflict = () => error(409, "Objective changed. Reload and compare your edits.")
const endpoint = "/agent-objectives"
const address = z.strictObject({
  objectiveID, tenantID: z.string(), agentID: z.string(), subject: z.string().regex(/^[a-f0-9]{64}$/),
})
const internal = address.extend({ write: objectiveWrite.optional() })
type Address = z.infer<typeof address>

// Only the verified workspace adapter constructs this request. Do not forward
// client headers, session IDs, or identity fields from the request body.
export async function objectiveRoute(request: Request, env: Env, agent: AgentRef, userID: string) {
  const url = new URL(request.url)
  const id = objectiveID.safeParse(url.pathname.slice("/api/objectives/".length))
  if (!id.success || url.search) return error(400, "Use one objective UUID without a query.")
  if (request.method !== "GET" && request.method !== "PUT") return error(405, "Use GET or PUT.")
  const write = request.method === "PUT" ? objectiveWrite.safeParse(await request.json().catch(() => null)) : undefined
  if (write && !write.success) return error(422, "Check the objective version, work order, budget and open decisions.")
  const { tenantID, agentID } = agent
  const subject = await sha256Hex(JSON.stringify(["objective-owner-v1", tenantID, agentID, userID]))
  const settings = env.SETTINGS.getByName(agentSettingsName(agent))
  const response = await settings.fetch("https://settings" + endpoint, {
    method: "POST", body: JSON.stringify({ objectiveID: id.data, tenantID, agentID, subject, write: write?.data }),
  })
  if (!response.ok) return response
  // Never reflect a submitted decision or persist a derived verdict. This
  // first record has no independently bound Work result.
  const record = await response.json<ObjectiveRecord>()
  const decision = await objectiveDecisionPacket(record)
  return Response.json({ ...record, decision }, { status: response.status, headers })
}

const head = address.extend({
  schemaVersion: z.literal(1), revision: z.int().positive().max(objectiveRevisionLimit),
})
const maxObjectives = 128

function readRecord(rows: Map<string, unknown>, key: string, owner: Address): ObjectiveRecord | null {
  if (rows.size === 0) return null
  const { schemaVersion, revision, ...identity } = head.parse(rows.get(key))
  if (JSON.stringify(identity) !== JSON.stringify(owner) || rows.size !== revision + 1) throw new Error("objective scope or revision mismatch")
  const versions = Array.from({ length: revision }, (_, index) => {
    const item = objectiveRevision.parse(rows.get(key + (index + 1)))
    if (item.revision !== index + 1) throw new Error("objective history incomplete")
    return item
  })
  const current = versions.pop()
  if (!current) throw new Error("objective history missing")
  const { tenantID, agentID, objectiveID } = owner
  return { schemaVersion, objectiveID, tenantID, agentID, current, history: versions }
}

function unchanged(current: ObjectiveRevision, write: ObjectiveWrite) {
  return current.spendCeilingUSD === write.spendCeilingUSD &&
    JSON.stringify(current.workOrder) === JSON.stringify(write.workOrder) &&
    JSON.stringify(current.unresolvedDecisions) === JSON.stringify(write.unresolvedDecisions)
}

function reply(record: ObjectiveRecord, status = 200) {
  return Response.json(record, { status, headers })
}

async function reserveRecord(txn: DurableObjectTransaction, owner: Address) {
  const key = "objective-count:v1:" + owner.subject
  const count = z.int().nonnegative().parse(await txn.get(key) ?? 0)
  if (count >= maxObjectives) return false
  await txn.put(key, count + 1)
  return true
}

function reconcile(record: ObjectiveRecord | null, write: ObjectiveWrite) {
  if (!record) return write.expectedRevision === 0 ? undefined : conflict()
  const { current } = record
  if (current.revision - write.expectedRevision === 1 && unchanged(current, write)) return reply(record)
  if (write.expectedRevision !== current.revision) return conflict()
  if (unchanged(current, write)) return reply(record)
  if (current.revision >= objectiveRevisionLimit) return error(409, "This objective has reached its revision limit.")
  return undefined
}

// One append and head in the same transaction. Nothing here can create an
// execution, spend reservation, decision answer, or durable delegation.
async function change(txn: DurableObjectTransaction, owner: Address, write?: ObjectiveWrite) {
  const key = `objective-record:v1:${owner.subject}:${owner.objectiveID}:`
  const rows = await txn.list({ prefix: key, limit: objectiveRevisionLimit + 2 })
  const record = readRecord(rows, key, owner)
  if (!write) return record ? reply(record) : error(404, "Objective not found.")
  const known = reconcile(record, write)
  if (known) return known
  const { schemaVersion, expectedRevision, ...intent } = write
  if (!record && !await reserveRecord(txn, owner)) return error(409, "This workspace account has reached its objective limit.")
  const revision = expectedRevision + 1
  const current = { ...intent, revision, recordedAt: Date.now() }
  await txn.put({ [key]: { schemaVersion, ...owner, revision }, [key + revision]: current })
  const { tenantID, agentID, objectiveID } = owner
  const history = record ? [...record.history, record.current] : []
  return reply({ schemaVersion, objectiveID, tenantID, agentID, current, history }, record ? 200 : 201)
}

export async function objectiveStore(request: Request, ctx: DurableObjectState) {
  const agent = settingsAgent(ctx.id.name)
  if (!agent || request.method !== "POST") return error(403, "An agent workspace is required.")
  const parsed = internal.safeParse(await request.json().catch(() => null))
  if (!parsed.success) return error(400, "Invalid objective request.")
  const { write, ...owner } = parsed.data
  if (agent.tenantID !== owner.tenantID || agent.agentID !== owner.agentID) return error(403, "Objective scope changed.")
  return ctx.storage.transaction(txn => change(txn, owner, write)).catch(unavailable)
}
