import { z } from "zod"
import { sha256Hex } from "../control-auth"
import type { AutomationScope } from "../conversation-state"
import type { AutomationRun } from "../workspace-automation"
import { isTerminalTurn } from "../turns"
import type { AutomationOptions, RunReceipt, StoredAutomation } from "./automations"

export const RECEIPT_LIMIT = 200
type ReceiptOptions = Pick<AutomationOptions, "queuedRunIDs" | "turnStates">
const prefix = "automationManualOutcome:"
const key = (requestID: string) => prefix + requestID
const uuid = z.string().uuid()
const manualRun = z.strictObject({
  trigger: z.literal("manual"), runID: uuid, ruleID: uuid, ruleRevision: z.number().int().positive(),
  at: z.number().int().nonnegative(), localDate: z.null(), dueAt: z.null(),
  status: z.enum(["queued", "blocked"]),
  turnID: z.string().startsWith("turn_").refine(value => uuid.safeParse(value.slice(5)).success).optional(),
  reason: z.enum(["queue_full", "admission_in_progress", "unavailable", "idempotency_conflict", "idempotency_expired",
    "budget_denied", "scope_changed", "repository_unavailable", "session_unavailable"]).optional(),
  slackDelivery: z.enum(["delivered", "blocked"]).optional(),
  slackDeliveryReason: z.enum(["scope_changed", "slack_unverified", "delivery_failed"]).optional(),
}).refine(run => run.status === "queued" ? !!run.turnID && !run.reason : !!run.reason)
  .refine(run => (run.slackDelivery === "blocked") === !!run.slackDeliveryReason)

const identity = { schemaVersion: z.literal(1), requestID: uuid }
const outcome = z.union([
  z.strictObject({ ...identity, scopeDigest: z.string().regex(/^[a-f0-9]{64}$/), run: manualRun }),
  z.strictObject({ ...identity, retired: z.literal(true) }),
])

export class ManualHistoryUnavailable extends Error {}

export function scopeDigest(scope: AutomationScope) {
  return sha256Hex(JSON.stringify([scope.profileID, scope.bindingID]))
}

export function publicRun(run: RunReceipt): AutomationRun {
  return {
    runID: run.runID,
    trigger: run.trigger,
    ruleID: run.ruleID,
    ruleRevision: run.ruleRevision,
    localDate: run.localDate,
    dueAt: run.dueAt,
    at: run.at,
    ...(run.webhookDuplicates ? { webhookDuplicates: run.webhookDuplicates, webhookLastDuplicateAt: run.webhookLastDuplicateAt } : {}),
    status: run.status,
    ...(run.turnID ? { turnID: run.turnID } : {}),
    ...(run.reason ? { reason: run.reason } : {}),
    ...(run.slackDelivery ? { slackDelivery: run.slackDelivery } : {}),
    ...(run.slackDeliveryReason ? { slackDeliveryReason: run.slackDeliveryReason } : {}),
  }
}

export async function liveReceipts(runs: RunReceipt[], options: ReceiptOptions) {
  const [queued, states] = await Promise.all([options.queuedRunIDs?.(), options.turnStates?.()])
  const active = new Set(queued)
  return runs.filter(run => {
    const state = run.turnID && states?.get(run.turnID)
    return run.slackDelivery === "pending" || active.has(run.runID) || (state && !isTerminalTurn(state))
  })
}

export async function bounded(
  txn: DurableObjectTransaction, runs: RunReceipt[], scope: AutomationScope, options: ReceiptOptions,
): Promise<RunReceipt[]> {
  if (runs.length <= RECEIPT_LIMIT) return runs
  const live = await liveReceipts(runs, options)
  const liveIDs = new Set(live.map((run) => run.runID))
  const inactive = runs.filter(run => !liveIDs.has(run.runID))
  await archiveManual(txn, inactive.slice(0, -RECEIPT_LIMIT), scope)
  return [...inactive.slice(-RECEIPT_LIMIT), ...live]
}

// A workspace discard, unlike deleting a rule, removes its retry history.
export async function clearManualHistory(txn: DurableObjectTransaction): Promise<void> {
  const batch = await txn.list({ prefix, limit: 128 })
  if (!batch.size) return
  await txn.delete([...batch.keys()])
  if (batch.size === 128) return clearManualHistory(txn)
}

// Before a rebind, retain the original authority even for legacy rows without a scope.
export async function rememberManualScope(stored: StoredAutomation) {
  const digest = await scopeDigest(stored.scope)
  for (const row of stored.runs) {
    if (row.trigger === "manual") row.scopeDigest ??= digest
  }
}

export type ManualReceipt = { scopeDigest: string; run: AutomationRun } | { retired: true }

export async function manualReceipt(txn: DurableObjectTransaction, stored: StoredAutomation, requestID: string): Promise<ManualReceipt | undefined> {
  const hot = stored.runs.find(run => run.trigger === "manual" && run.requestID === requestID)
  if (hot) return { scopeDigest: hot.scopeDigest ?? await scopeDigest(stored.scope), run: publicRun(hot) }
  const saved = await txn.get<unknown>(key(requestID)).catch(() => { throw new ManualHistoryUnavailable() })
  if (saved === undefined) return undefined
  const parsed = outcome.safeParse(saved)
  if (!parsed.success || parsed.data.requestID !== requestID) throw new ManualHistoryUnavailable()
  return parsed.data
}

// Only immutable rows reach this point. Keep task text, Slack content, destinations
// and webhook payloads out of the index. A failed write must abort the admitting transaction.
export async function archiveManual(txn: DurableObjectTransaction, runs: RunReceipt[], scope?: AutomationScope) {
  const rows = runs.filter(row => row.trigger === "manual" && row.requestID !== undefined)
  if (!rows.length) return
  const digest = scope && await scopeDigest(scope)
  await Promise.all(rows.map(async row => {
    const saved = outcome.safeParse({
      schemaVersion: 1, requestID: row.requestID,
      ...(scope ? { scopeDigest: row.scopeDigest ?? digest, run: publicRun(row) } : { retired: true }),
    })
    if (!saved.success) throw new ManualHistoryUnavailable()
    await txn.put(key(saved.data.requestID), saved.data).catch(() => { throw new ManualHistoryUnavailable() })
  }))
}
