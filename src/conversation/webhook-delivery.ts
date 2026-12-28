import { z } from "zod"
import { UNRESOLVED_HOOK_PREFIX } from "../turn-receipts"
import { webhookResponse, type webhookIngest, type webhookSettings } from "../automation-webhook-route"
import type { AutomationScope } from "../conversation-state"
import { webhookDeliveryBackend as backend } from "../blood/api-webhook-delivery"
import type { WebhookResponsePlan } from "../blood/api-webhook-delivery"
import { sha256Hex } from "../control-auth"
import type { Env } from "../env"
import { parseConversationKey } from "../tenancy"
import { ownerIdentity } from "../workspace-owner-identity"
import type { RunReceipt, StoredAutomation } from "./automations"
import { manageHook, type SavedHook } from "./webhook-settings"

const CONSTANTS = backend.webhookDeliveryConstants()

const { logPrefix, receiptPrefix, rateKey } = CONSTANTS
const receiptKey = backend.webhookReceiptKey
const unresolvedKey = (key: string) => UNRESOLVED_HOOK_PREFIX + key.slice(receiptPrefix.length)
const expiryKey = (at: number, runID: string) => logPrefix + String(at).padStart(15, "0") + ":" + runID

type HookEnv = Pick<Env, "TENANCY" | "VAULT_MASTER_KEY">
type Event = { path: string; deliveryID: string; timestamp: number; body: string }
const receiptSchema = z.strictObject({
  digest: z.string().regex(/^[a-f0-9]{64}$/),
  at: z.number().int().nonnegative(),
  status: z.enum(["accepted", "skipped", "failed"]),
  runID: z.string().uuid(),
})
type Receipt = z.infer<typeof receiptSchema>

interface Context {
  storage: DurableObjectStorage
  env?: HookEnv
  key?: string
  storageKey: string
  scope(): Promise<AutomationScope | null>
  matches(left: AutomationScope, right: AutomationScope | null): boolean
  withLock<T>(task: () => Promise<T>): Promise<T>
  accept(stored: StoredAutomation, task: string, id: string): Promise<RunReceipt>
  bounded(txn: DurableObjectTransaction, runs: RunReceipt[], scope: AutomationScope): Promise<RunReceipt[]>
}

async function clearBatches(txn: DurableObjectTransaction, prefix: typeof receiptPrefix | typeof logPrefix): Promise<void> {
  const limit = 128
  const rows = await txn.list({ prefix, limit })
  if (rows.size) await txn.delete([...rows.keys()])
  if (rows.size === limit) return clearBatches(txn, prefix)
}

// Only a workspace reset retires delivery history across every rule generation.
export async function clearWebhookHistory(txn: DurableObjectTransaction) {
  await clearBatches(txn, receiptPrefix)
  await clearBatches(txn, logPrefix)
  await txn.delete(rateKey)
}

function responsePlan(plan: WebhookResponsePlan) {
  return webhookResponse(plan.body, plan.status)
}

const denied = () => responsePlan(backend.webhookErrorPlan("denied"))

async function rateLimited(txn: DurableObjectTransaction, now: number) {
  const recent = await txn.get<number[]>(rateKey) ?? []
  const plan = backend.webhookRatePlan(recent, now)
  if (plan.limited) return true
  await txn.put(rateKey, plan.next)
  return false
}

function retained(stored: StoredAutomation, runID: string) {
  return stored.runs.find(run => run.trigger === "webhook" && run.ruleID === stored.rule.ruleID && run.runID === runID)
}

// Earlier renewals could leave multiple runs under the same delivery hash.
// Preserve the last verifiable acknowledgement until all linked rows are gone.
function linked(stored: StoredAutomation, key: string) {
  return stored.runs.some(run => run.trigger === "webhook" && run.requestID && receiptKey(run.ruleID, run.requestID) === key)
}

function protectedDelivery(stored: StoredAutomation, key: string, records: Map<string, unknown>, receipt: Receipt) {
  return records.has(unresolvedKey(key)) || retained(stored, receipt.runID) || linked(stored, key)
}

// Only sweep the receipt generation named by the marker. Move retained rows
// behind the due backlog without changing the original seven-day cutoff.
async function expire(txn: DurableObjectTransaction, stored: StoredAutomation, now: number) {
  const range = backend.webhookExpireRange(now)
  const batch = await txn.list<string>({ prefix: range.prefix, end: range.end, limit: range.limit })
  if (!batch.size) return
  const keys = [...new Set(batch.values())]
  const records = await txn.get<unknown>([...keys, ...keys.map(unresolvedKey)])
  const remove = new Set(batch.keys())
  const later: Record<string, string> = {}
  for (const [marker, key] of batch) {
    const parsed = receiptSchema.safeParse(records.get(key))
    if (!parsed.success || !key.startsWith(receiptPrefix)) continue
    const receipt = parsed.data
    if (!marker.endsWith(":" + receipt.runID) || backend.webhookReceiptLive(receipt, now)) continue
    if (protectedDelivery(stored, key, records, receipt)) {
      later[expiryKey(now + 3_600_000, receipt.runID)] = key
    } else remove.add(key)
  }
  await txn.delete([...remove])
  if (Object.keys(later).length) await txn.put(later)
}

function matchingGeneration(stored: StoredAutomation, key: string, records: Map<string, unknown>, runID: string) {
  const marker = unresolvedKey(key)
  if (records.has(marker) && records.get(marker) !== runID) return false
  const row = retained(stored, runID)
  return row?.requestID === undefined || receiptKey(row.ruleID, row.requestID) === key
}

function priorDelivery(stored: StoredAutomation, key: string, records: Map<string, unknown>, now: number) {
  const marker = unresolvedKey(key)
  const saved = records.get(key)
  // Older cleanup could erase a live receipt. A surviving delivery hash
  // proves prior use, but cannot prove which body or acknowledgement it had.
  if (saved === undefined && !records.has(marker) && !linked(stored, key)) return undefined
  const parsed = receiptSchema.safeParse(saved)
  if (!parsed.success) return "unverifiable"
  const prior = parsed.data
  if (!matchingGeneration(stored, key, records, prior.runID)) return "unverifiable"
  if (backend.webhookReceiptLive(prior, now) || protectedDelivery(stored, key, records, prior)) return prior
  return undefined
}

function acknowledgement(receipt: Receipt, replayed: boolean) {
  return responsePlan(backend.webhookAckPlan(receipt, replayed))
}

function duplicate(stored: StoredAutomation, prior: Receipt, digest: string, now: number) {
  const run = retained(stored, prior.runID)
  const plan = backend.webhookDuplicatePlan({ runs: run ? [run] : [] }, prior, digest, now)
  if (run && plan.runIndex !== null && plan.duplicates !== null && plan.duplicateAt !== null) {
    run.webhookDuplicates = plan.duplicates
    run.webhookLastDuplicateAt = plan.duplicateAt
  }
  return responsePlan(plan.response)
}

function evaluate(body: string, hook: SavedHook, enabled: boolean) {
  return backend.webhookEvaluate(body, hook, enabled)
}

async function run(context: Context, stored: StoredAutomation, hook: SavedHook, event: { body: string; id: string }): Promise<RunReceipt> {
  const mapped = evaluate(event.body, hook, stored.rule.enabled)
  if (!mapped.hasData) {
    const entry = backend.webhookBlockedEntry<RunReceipt>(stored, {
      runID: crypto.randomUUID(), at: Date.now(), status: mapped.status, reason: mapped.reason,
    })
    return { ...entry, requestID: event.id }
  }
  const plan = backend.webhookTaskPlan(stored.rule.task, hook.event, mapped.data)
  return context.accept(stored, plan.task, event.id)
}

async function receive(context: Context, txn: DurableObjectTransaction, stored: StoredAutomation, event: Event) {
  const hook = stored.webhook
  const now = Date.now()
  if (!hook || !backend.webhookReceiveGate(hook, event.path, event.timestamp, now)) return denied()
  if (await rateLimited(txn, now)) return responsePlan(backend.webhookErrorPlan("rate"))
  const [id, digest] = await Promise.all([sha256Hex(event.deliveryID), sha256Hex(event.body), expire(txn, stored, now)])
  const key = receiptKey(stored.rule.ruleID, id)
  const prior = priorDelivery(stored, key, await txn.get<unknown>([key, unresolvedKey(key)]), now)
  if (prior === "unverifiable") return webhookResponse({
    error: "Cannot verify the original delivery. No new run started. Check automation history before sending a new event.",
  }, 409)
  if (prior) {
    const result = duplicate(stored, prior, digest, now)
    await txn.put(context.storageKey, stored)
    return result
  }
  const entry = await run(context, stored, hook, { body: event.body, id })
  const receipt = backend.webhookReceipt({ digest, at: now, runID: entry.runID, entryStatus: entry.status })
  stored.runs = await context.bounded(txn, [...stored.runs, entry], stored.scope)
  await txn.put(context.storageKey, stored)
  await txn.put(key, receipt)
  await txn.put(backend.webhookExpiryLogKey(now, entry.runID), key)
  return acknowledgement(receipt, false)
}

export function isWebhookRoute(path: string): path is typeof webhookIngest | typeof webhookSettings {
  return backend.webhookIsRoute(path)
}

export async function processWebhook(context: Context, request: Request): Promise<Response> {
  const { key, env, storage, storageKey } = context
  const agent = parseConversationKey(key)
  const requestAllowed = backend.webhookRequestGate(Boolean(key), Boolean(env), Boolean(agent), request.method)
  if (!key || !env || !agent || !requestAllowed) return denied()
  const management = backend.webhookIsSettings(new URL(request.url).pathname)
  const body = await request.json<Event & { userID?: string; input?: unknown }>()
  return context.withLock(async () => {
    const owner = await ownerIdentity(env, agent)
    if (!owner || !backend.webhookOwnerGate(owner, management, body.userID !== undefined, body.userID ?? null)) return denied()
    return storage.transaction(async txn => {
      const stored = await txn.get<StoredAutomation>(storageKey)
      if (!stored || !context.matches(stored.scope, await context.scope())) return denied()
      if (management) return manageHook(stored, body.input, { key, master: env.VAULT_MASTER_KEY,
        owner: owner.hash, save: value => txn.put(storageKey, value) })
      if (!backend.webhookIngestOwnerAllowed(owner.hash, stored)) return denied()
      return receive(context, txn, stored, body)
    })
  })
}

/** A queued event may wait across account or agent replacement. Recheck before spending or dispatch. */
export async function verifiedAutomationScope(scope: Promise<AutomationScope | null>, env: HookEnv, key?: string, expected?: string) {
  const current = await scope
  const gate = backend.webhookScopeGate({
    expectedPresent: expected !== undefined, expected: expected ?? null, current: current ?? null, key: key ?? null,
  })
  if (gate === "return_current") return current
  if (gate === "null") return null
  const agent = parseConversationKey(key)
  if (!agent) return null
  const owner = await ownerIdentity(env, agent).catch(() => undefined)
  return backend.webhookScopeOwnerMatches(owner ?? null, expected ?? null) ? current : null
}
