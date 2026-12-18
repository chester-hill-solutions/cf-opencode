import { z } from "zod"
import { sha256Hex } from "../control-auth"
import { hasControl } from "./canonical"

/** Source-owned Conversation store receipt for one permission decision. */

export const PERMISSION_DECISION_PREFIX = "permissionDecision:"
export const PERMISSION_DECISION_RECEIPT_LIMIT = 64
export const PERMISSION_DECISION_RECEIPT_RETENTION_MS = 30 * 24 * 60 * 60 * 1000

const boundedId = z.string().min(1).max(256).refine((value) => !hasControl(value), "must not contain control characters")
const nullableId = boundedId.nullable()

export const PERMISSION_DECISION_VALUES = [
  "allow_once", "allow_always", "deny", "allow_repository_inspection", "use_repository_tools", "approval_required", "unknown",
] as const
export const PERMISSION_DECISION_OUTCOMES = ["sent", "blocked", "unknown", "failed"] as const
export const PERMISSION_DECISION_ROUTES = ["slack", "http", "mcp", "browser", "api", "unknown"] as const
export const PERMISSION_ACTOR_KINDS = [
  "human", "slack_user", "api_key", "operator", "session", "agent", "automation", "service", "unknown",
] as const

export const permissionDecision = z.enum(PERMISSION_DECISION_VALUES)
export const permissionDecisionOutcome = z.enum(PERMISSION_DECISION_OUTCOMES)
export const permissionRoute = z.enum(PERMISSION_DECISION_ROUTES)

export const permissionDecisionReceiptSchema = z.strictObject({
  schemaVersion: z.literal(1),
  receiptID: z.string().regex(/^pd_[0-9a-f]{32}$/),
  conversationID: boundedId,
  requestID: boundedId,
  turnID: nullableId,
  sessionID: nullableId,
  decision: permissionDecision,
  outcome: permissionDecisionOutcome,
  reasonCode: boundedId,
  action: nullableId,
  actor: z.strictObject({ kind: z.enum(PERMISSION_ACTOR_KINDS), id: nullableId }),
  route: permissionRoute,
  policyRevision: z.strictObject({
    settingsVersion: z.int().nonnegative().nullable(),
    policyDigest: z.string().regex(/^[0-9a-f]{64}$/).nullable(),
  }),
  decidedAt: z.int().nonnegative(),
})

export type PermissionDecisionReceipt = z.infer<typeof permissionDecisionReceiptSchema>
export type PermissionDecision = z.infer<typeof permissionDecision>
export type PermissionDecisionOutcome = z.infer<typeof permissionDecisionOutcome>
export type PermissionDecisionRoute = z.infer<typeof permissionRoute>

export type PermissionDecisionActor = PermissionDecisionReceipt["actor"]

export interface PermissionDecisionStorage {
  get<T = unknown>(key: string): Promise<T | undefined>
  put(key: string, value: unknown): Promise<void>
  delete(key: string): Promise<boolean>
  list<T = unknown>(options?: { prefix?: string; limit?: number }): Promise<Map<string, T>>
}

export interface PermissionDecisionReceiptInput {
  conversationID: string
  requestID: string
  turnID: string | null
  sessionID: string | null
  decision: PermissionDecision
  outcome: PermissionDecisionOutcome
  reasonCode: string
  action: string | null
  actor: PermissionDecisionActor
  route: PermissionDecisionRoute
  policyRevision: PermissionDecisionReceipt["policyRevision"]
}

export interface PermissionReceiptRetention {
  now?: number
  limit?: number
  retentionMs?: number
}

function receiptKey(decidedAt: number, receiptID: string): string {
  return PERMISSION_DECISION_PREFIX + String(decidedAt).padStart(16, "0") + ":" + receiptID
}

function compareReceipts(left: PermissionDecisionReceipt, right: PermissionDecisionReceipt): number {
  return left.decidedAt - right.decidedAt || left.receiptID.localeCompare(right.receiptID)
}

interface StoredReceipt {
  key: string
  receipt: PermissionDecisionReceipt
}

async function storedReceipts(storage: Pick<PermissionDecisionStorage, "list">, options: Required<PermissionReceiptRetention>): Promise<StoredReceipt[]> {
  const rows = await storage.list<unknown>({ prefix: PERMISSION_DECISION_PREFIX, limit: options.limit + 64 })
  const receipts: StoredReceipt[] = []
  for (const [key, value] of rows) {
    const parsed = permissionDecisionReceiptSchema.safeParse(value)
    if (parsed.success) receipts.push({ key, receipt: parsed.data })
  }
  return receipts.sort((left, right) => compareReceipts(left.receipt, right.receipt))
}

function retentionOptions(options: PermissionReceiptRetention): Required<PermissionReceiptRetention> {
  return {
    now: options.now ?? Date.now(),
    limit: options.limit ?? PERMISSION_DECISION_RECEIPT_LIMIT,
    retentionMs: options.retentionMs ?? PERMISSION_DECISION_RECEIPT_RETENTION_MS,
  }
}

/** Read the bounded, unexpired receipt list for this conversation. */
export async function listPermissionDecisionReceipts(
  storage: Pick<PermissionDecisionStorage, "list">,
  options: PermissionReceiptRetention = {},
): Promise<PermissionDecisionReceipt[]> {
  const resolved = retentionOptions(options)
  const cutoff = resolved.now - resolved.retentionMs
  const rows = await storedReceipts(storage, resolved)
  return rows.filter((row) => row.receipt.decidedAt >= cutoff).slice(-resolved.limit).map((row) => row.receipt)
}

async function prune(storage: PermissionDecisionStorage, resolved: Required<PermissionReceiptRetention>): Promise<StoredReceipt[]> {
  const rows = await storedReceipts(storage, resolved)
  const cutoff = resolved.now - resolved.retentionMs
  const valid = rows.filter((row) => row.receipt.decidedAt >= cutoff)
  const stale = rows.filter((row) => row.receipt.decidedAt < cutoff)
  const keep = new Set(valid.slice(-resolved.limit).map((row) => row.key))
  const remove = [...stale, ...valid.filter((row) => !keep.has(row.key))]
  await Promise.all(remove.map((row) => storage.delete(row.key)))
  return valid.filter((row) => keep.has(row.key))
}

/** Prune expired and over-limit receipts; returns the retained receipts. */
export async function prunePermissionDecisionReceipts(
  storage: PermissionDecisionStorage,
  options: PermissionReceiptRetention = {},
): Promise<PermissionDecisionReceipt[]> {
  const retained = await prune(storage, retentionOptions(options))
  return retained.map((row) => row.receipt)
}

/**
 * Persist one receipt at most once per requestID. A replay returns the original
 * decision; expired or excess receipts are removed before the write.
 */
export async function recordPermissionDecision(
  storage: PermissionDecisionStorage,
  input: PermissionDecisionReceiptInput,
  options: PermissionReceiptRetention = {},
): Promise<PermissionDecisionReceipt> {
  const resolved = retentionOptions(options)
  const retained = await prune(storage, resolved)
  const prior = retained.find((row) => row.receipt.conversationID === input.conversationID && row.receipt.requestID === input.requestID)
  if (prior) return prior.receipt
  const digest = await sha256Hex(input.conversationID + "\u0000" + input.requestID)
  const receipt = permissionDecisionReceiptSchema.parse({
    schemaVersion: 1,
    receiptID: "pd_" + digest.slice(0, 32),
    conversationID: input.conversationID,
    requestID: input.requestID,
    turnID: input.turnID,
    sessionID: input.sessionID,
    decision: input.decision,
    outcome: input.outcome,
    reasonCode: input.reasonCode,
    action: input.action,
    actor: input.actor,
    route: input.route,
    policyRevision: input.policyRevision,
    decidedAt: resolved.now,
  })
  const retainedWithCandidate = [...retained.map((row) => row.receipt), receipt].sort(compareReceipts)
  const kept = retainedWithCandidate.slice(-resolved.limit)
  const keptIDs = new Set(kept.map((row) => row.receiptID))
  const dropped = retained.filter((row) => !keptIDs.has(row.receipt.receiptID))
  await Promise.all(dropped.map((row) => storage.delete(row.key)))
  if (keptIDs.has(receipt.receiptID)) await storage.put(receiptKey(receipt.decidedAt, receipt.receiptID), receipt)
  return receipt
}
