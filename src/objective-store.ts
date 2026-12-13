import { z } from "zod"
import { admission, objectiveAdmission, issue as error } from "./objective-admission"
import type { HarnessSettings } from "./settings"
import {
  objectiveID, objectiveRevision, objectiveRevisionLimit, objectiveWrite,
  type ObjectiveRecord, type ObjectiveRevision, type ObjectiveWrite,
} from "./objective-record"
import { settingsAgent } from "./vault"

const unavailable = () => error(503, "Objective unavailable. Reload before retrying.")
const conflict = () => error(409, "Objective changed. Reload and compare your edits.")
const address = z.strictObject({
  objectiveID, tenantID: z.string(), agentID: z.string(), subject: z.string().regex(/^[a-f0-9]{64}$/),
})
const internal = address.extend({ write: objectiveWrite.optional(), action: admission.optional() })
type Input = z.infer<typeof internal>
type Address = z.infer<typeof address>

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
  if (current.revision - write.expectedRevision === 1 && unchanged(current, write)) return record
  if (write.expectedRevision !== current.revision) return conflict()
  if (unchanged(current, write)) return record
  if (current.revision >= objectiveRevisionLimit) return error(409, "This objective has reached its revision limit.")
  return undefined
}

// One append and head in the same transaction. Nothing here can create an
// execution, spend reservation, decision answer, or durable delegation.
async function change(txn: DurableObjectTransaction, owner: Address, write?: ObjectiveWrite) {
  const key = `objective-record:v1:${owner.subject}:${owner.objectiveID}:`
  const rows = await txn.list({ prefix: key, limit: objectiveRevisionLimit + 2 })
  const record = readRecord(rows, key, owner)
  if (!write) return record ?? error(404, "Objective not found.")
  const known = reconcile(record, write)
  if (known) return known
  const { schemaVersion, expectedRevision, ...intent } = write
  if (!record && !await reserveRecord(txn, owner)) return error(409, "This workspace account has reached its objective limit.")
  const revision = expectedRevision + 1
  const current = { ...intent, revision, recordedAt: Date.now() }
  await txn.put({ [key]: { schemaVersion, ...owner, revision }, [key + revision]: current })
  const { tenantID, agentID, objectiveID } = owner
  const history = record ? [...record.history, record.current] : []
  return { schemaVersion, objectiveID, tenantID, agentID, current, history, created: !record }
}

export async function objectiveStore(request: Request, ctx: DurableObjectState, settings: HarnessSettings) {
  const agent = settingsAgent(ctx.id.name)
  if (!agent || request.method !== "POST") return error(403, "An agent workspace is required.")
  const parsed = internal.safeParse(await request.json().catch(() => null))
  if (!parsed.success) return error(400, "Invalid objective request.")
  const owner = parsed.data
  if (agent.tenantID !== owner.tenantID || agent.agentID !== owner.agentID) return error(403, "Objective scope changed.")
  return ctx.storage.transaction(txn => apply(txn, parsed.data, settings)).catch(unavailable)
}

async function apply(txn: DurableObjectTransaction, input: Input, settings: HarnessSettings) {
  const { write, action, ...owner } = input
  if (write && action) return error(400, "Save and authorize separately.")
  const value = await change(txn, owner, write)
  if (value instanceof Response) return value
  const { created, ...record } = value as ObjectiveRecord & { created?: boolean }
  const key = `objective-turn:v1:${owner.subject}:${owner.objectiveID}`
  return objectiveAdmission(txn, key, record, settings, action, created ? 201 : 200)
}
