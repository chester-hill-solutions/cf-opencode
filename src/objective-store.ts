import { z } from "zod"
import { admission, objectiveAdmission, objectiveBinding, issue as error } from "./objective-admission"
import { repositoryAction, repositoryBinding, storeRepositoryApproval } from "./objective-repository"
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
const internal = address.extend({ writerHash: objectiveBinding.shape.ownerHash.optional(), write: objectiveWrite.optional(), action: admission.optional(), repositoryAction: repositoryAction.optional() })
type Input = z.infer<typeof internal>
type Address = z.infer<typeof address>

const head = address.extend({
  creatorHash: objectiveBinding.shape.ownerHash.optional(), repository: repositoryBinding.optional(),
  link: objectiveBinding.optional(), schemaVersion: z.literal(1), revision: z.int().positive().max(objectiveRevisionLimit),
})
const maxObjectives = 128

function readRecord(rows: Map<string, unknown>, key: string, owner: Address) {
  if (rows.size === 0) return null
  const { schemaVersion, revision, link, creatorHash, repository, ...identity } = head.parse(rows.get(key))
  if (JSON.stringify(identity) !== JSON.stringify(owner) || rows.size !== revision + 1) throw new Error("objective scope or revision mismatch")
  const versions = Array.from({ length: revision }, (_, index) => {
    const item = objectiveRevision.parse(rows.get(key + (index + 1)))
    if (item.revision !== index + 1) throw new Error("objective history incomplete")
    return item
  })
  const current = versions.pop()
  if (!current) throw new Error("objective history missing")
  const { tenantID, agentID, objectiveID } = owner
  return { creatorHash, repository, record: { schemaVersion, objectiveID, tenantID, agentID, current, history: versions }, link: link ?? null }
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

function revisionAuthority(saved: ReturnType<typeof readRecord>, writerHash?: string) {
  const creatorHash = saved ? saved.creatorHash : writerHash
  const repository = saved?.repository?.claimed ? saved.repository : undefined
  return { creatorHash, repository, link: saved?.link ?? null }
}

function committedOwner(saved: ReturnType<typeof readRecord>) {
  return saved?.link?.ownerHash ?? saved?.repository?.approval.ownerHash
}

// One append and head in the same transaction. Nothing here can create an
// execution, spend reservation, decision answer, or durable delegation.
async function change(txn: DurableObjectTransaction, key: string, owner: Address, input: Input) {
  const rows = await txn.list({ prefix: key, limit: objectiveRevisionLimit + 2 })
  const saved = readRecord(rows, key, owner)
  const { write, writerHash } = input
  if (!write) return saved ?? error(404, "Objective not found.")
  const identity = committedOwner(saved)
  if (identity && identity !== writerHash) return error(403, "Workspace owner changed.")
  const known = resolveEdit(saved, write)
  if (known) return known
  return append({ txn, key, owner }, saved, write, writerHash)
}

function resolveEdit(saved: ReturnType<typeof readRecord>, write: ObjectiveWrite) {
  const known = reconcile(saved?.record ?? null, write)
  if (known instanceof Response) return known
  return known ? saved : undefined
}

async function append({ txn, key, owner }: { txn: DurableObjectTransaction; key: string; owner: Address },
  saved: ReturnType<typeof readRecord>, write: ObjectiveWrite, writerHash?: string) {
  const record = saved?.record ?? null
  const { schemaVersion, expectedRevision, ...intent } = write
  if (!record && !await reserveRecord(txn, owner)) return error(409, "This workspace account has reached its objective limit.")
  const revision = expectedRevision + 1
  const current = { ...intent, revision, recordedAt: Date.now() }
  const { link, creatorHash, repository } = revisionAuthority(saved, writerHash)
  await txn.put({ [key]: { schemaVersion, ...owner, revision, creatorHash, repository, link: link ?? undefined }, [key + revision]: current })
  const { tenantID, agentID, objectiveID } = owner
  const history = record ? [...record.history, record.current] : []
  return { creatorHash, repository, record: { schemaVersion, objectiveID, tenantID, agentID, current, history }, link, created: !record }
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
  const { write, action, writerHash: _writer, repositoryAction, ...owner } = input
  if ([write, action, repositoryAction].filter(Boolean).length > 1) return error(400, "Save and authorize separately.")
  const key = `objective-record:v1:${owner.subject}:${owner.objectiveID}:`
  const value = await change(txn, key, owner, input)
  if (value instanceof Response) return value
  if (repositoryAction) return storeRepositoryApproval({ txn, key, ...value, settings }, repositoryAction)
  const status = "created" in value && value.created ? 201 : 200
  return objectiveAdmission({ txn, key, ...value, settings, repositoryStarted: value.repository?.claimed }, action, status)
}
