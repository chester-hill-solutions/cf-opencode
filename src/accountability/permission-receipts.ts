import { z } from "zod"
import { sha256Hex } from "../control-auth"
import type { KeyValueStorage } from "../state"
import { compareCodeUnits, hasControl } from "./canonical"

/** Source-owned Conversation store receipt for one permission decision. */

export const PERMISSION_DECISION_PREFIX = "permissionDecision:"
export const PERMISSION_DECISION_RECEIPT_LIMIT = 64
export const PERMISSION_DECISION_RECEIPT_RETENTION_MS = 30 * 24 * 60 * 60 * 1000
export const PERMISSION_RECEIPT_OUTSIDE_WINDOW = "Permission receipt is outside the retained window"

const boundedId = z.string().min(1).max(256).refine((value) => !hasControl(value), "must not contain control characters")
const nullableId = boundedId.nullable()
const actionLabel = z.string().regex(/^[A-Za-z][A-Za-z0-9_.:-]{0,127}$/).nullable()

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
  action: actionLabel,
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

export interface PermissionDecisionListStorage {
  list<T = unknown>(options?: { prefix?: string; limit?: number }): Promise<Map<string, T>>
}

export type PermissionDecisionTransactionStorage = PermissionDecisionListStorage & Pick<KeyValueStorage, "get" | "put" | "delete">

export interface PermissionDecisionStorage extends PermissionDecisionTransactionStorage {
  transaction<T>(task: (transaction: PermissionDecisionTransactionStorage) => Promise<T>): Promise<T>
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

export interface PermissionReceiptScan {
  receipts: PermissionDecisionReceipt[]
  invalid: number
  truncated: number
}

function receiptKey(decidedAt: number, receiptID: string): string {
  return PERMISSION_DECISION_PREFIX + String(decidedAt).padStart(16, "0") + ":" + receiptID
}

function compareReceipts(left: PermissionDecisionReceipt, right: PermissionDecisionReceipt): number {
  return left.decidedAt - right.decidedAt || compareCodeUnits(left.receiptID, right.receiptID)
}

function retentionOptions(options: PermissionReceiptRetention): Required<PermissionReceiptRetention> {
  return {
    now: options.now ?? Date.now(),
    limit: options.limit ?? PERMISSION_DECISION_RECEIPT_LIMIT,
    retentionMs: options.retentionMs ?? PERMISSION_DECISION_RECEIPT_RETENTION_MS,
  }
}

interface StoredReceipt {
  key: string
  receipt: PermissionDecisionReceipt
}

interface RawScan {
  rows: Map<string, unknown>
  malformed: string[]
  valid: StoredReceipt[]
  truncated: number
}

async function scanRaw(
  storage: PermissionDecisionListStorage,
  resolved: Required<PermissionReceiptRetention>,
  maxScanRows = Infinity,
): Promise<RawScan> {
  const scanLimit = Math.min(resolved.limit + 64, maxScanRows)
  const rows = await storage.list<unknown>({ prefix: PERMISSION_DECISION_PREFIX, limit: scanLimit })
  const malformed: string[] = []
  const valid: StoredReceipt[] = []
  for (const [key, value] of rows) {
    const parsed = permissionDecisionReceiptSchema.safeParse(value)
    if (parsed.success) valid.push({ key, receipt: parsed.data })
    else malformed.push(key)
  }
  valid.sort((left, right) => compareReceipts(left.receipt, right.receipt))
  return {
    rows,
    malformed,
    valid,
    truncated: rows.size >= scanLimit ? 1 : 0,
  }
}

/**
 * Read the bounded, unexpired receipt list and report malformed or truncated rows.
 * Set maxScanRows to keep the 64 extra scan rows within the store's list limit.
 * A full page may hide later receipts even if filtering removes some rows.
 */
export async function scanPermissionDecisionReceipts(
  storage: PermissionDecisionListStorage,
  options: PermissionReceiptRetention & {
    maxScanRows?: number
    onExpired?: (conversationID: string, decidedAt: number) => void
  } = {},
): Promise<PermissionReceiptScan> {
  const resolved = retentionOptions(options)
  const scan = await scanRaw(storage, resolved, options.maxScanRows)
  const cutoff = resolved.now - resolved.retentionMs
  const unexpired: PermissionDecisionReceipt[] = []
  for (const { receipt } of scan.valid) {
    if (receipt.decidedAt >= cutoff) unexpired.push(receipt)
    else if (receipt.decidedAt < cutoff) options.onExpired?.(receipt.conversationID, receipt.decidedAt)
  }
  const excess = Math.max(0, unexpired.length - resolved.limit)
  return {
    receipts: unexpired.slice(-resolved.limit),
    invalid: scan.malformed.length,
    truncated: scan.truncated + excess,
  }
}

export async function listPermissionDecisionReceipts(
  storage: PermissionDecisionListStorage,
  options: PermissionReceiptRetention = {},
): Promise<PermissionDecisionReceipt[]> {
  return (await scanPermissionDecisionReceipts(storage, options)).receipts
}

function droppedKeys(scan: RawScan, keepKeys: ReadonlySet<string>): string[] {
  const dropped = scan.valid.filter((row) => !keepKeys.has(row.key)).map((row) => row.key)
  return [...scan.malformed, ...dropped]
}

async function removeKeys(storage: PermissionDecisionTransactionStorage, keys: readonly string[]): Promise<void> {
  await Promise.all(keys.map((key) => storage.delete(key)))
}

async function prunePrepared(
  storage: PermissionDecisionTransactionStorage,
  resolved: Required<PermissionReceiptRetention>,
): Promise<StoredReceipt[]> {
  const scan = await scanRaw(storage, resolved)
  const cutoff = resolved.now - resolved.retentionMs
  const unexpired = scan.valid.filter((row) => row.receipt.decidedAt >= cutoff)
  const keep = unexpired.slice(-resolved.limit)
  await removeKeys(storage, droppedKeys(scan, new Set(keep.map((row) => row.key))))
  return keep
}

/** Prune expired, excess and malformed receipts inside one storage transaction. */
export async function prunePermissionDecisionReceipts(
  storage: PermissionDecisionStorage,
  options: PermissionReceiptRetention = {},
): Promise<PermissionDecisionReceipt[]> {
  const resolved = retentionOptions(options)
  const retained = await storage.transaction((transaction) => prunePrepared(transaction, resolved))
  return retained.map((row) => row.receipt)
}

function candidateReceipt(input: PermissionDecisionReceiptInput, receiptID: string, decidedAt: number): PermissionDecisionReceipt {
  const parsed = permissionDecisionReceiptSchema.safeParse({
    schemaVersion: 1,
    receiptID,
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
    decidedAt,
  })
  if (!parsed.success) throw new Error("Invalid permission decision receipt")
  return parsed.data
}

async function writePrepared(
  storage: PermissionDecisionTransactionStorage,
  input: PermissionDecisionReceiptInput,
  receipt: PermissionDecisionReceipt,
  resolved: Required<PermissionReceiptRetention>,
): Promise<PermissionDecisionReceipt> {
  const scan = await scanRaw(storage, resolved)
  const cutoff = resolved.now - resolved.retentionMs
  const unexpired = scan.valid.filter((row) => row.receipt.decidedAt >= cutoff)
  const prior = unexpired.find((row) =>
    row.receipt.conversationID === input.conversationID && row.receipt.requestID === input.requestID)
  if (prior) {
    await removeKeys(storage, droppedKeys(scan, new Set([...unexpired.slice(-resolved.limit)].map((row) => row.key)).add(prior.key)))
    return prior.receipt
  }
  const candidateKey = receiptKey(receipt.decidedAt, receipt.receiptID)
  const combined = [...unexpired, { key: candidateKey, receipt }]
    .sort((left, right) => compareReceipts(left.receipt, right.receipt))
  const keepKeys = new Set(combined.slice(-resolved.limit).map((row) => row.key))
  if (!keepKeys.has(candidateKey)) throw new Error(PERMISSION_RECEIPT_OUTSIDE_WINDOW)
  await removeKeys(storage, droppedKeys(scan, keepKeys))
  await storage.put(candidateKey, receipt)
  return receipt
}

/**
 * Persist one receipt at most once per requestID inside a single storage
 * transaction. Invalid input is rejected before any deletion or write.
 */
export async function recordPermissionDecision(
  storage: PermissionDecisionStorage,
  input: PermissionDecisionReceiptInput,
  options: PermissionReceiptRetention = {},
): Promise<PermissionDecisionReceipt> {
  const resolved = retentionOptions(options)
  const digest = await sha256Hex(input.conversationID + "\u0000" + input.requestID)
  const receipt = candidateReceipt(input, "pd_" + digest.slice(0, 32), resolved.now)
  return storage.transaction((transaction) => writePrepared(transaction, input, receipt, resolved))
}
