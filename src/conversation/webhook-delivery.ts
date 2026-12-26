import { webhookResponse, type webhookIngest, type webhookSettings } from "../automation-webhook-route"
import type { AutomationScope } from "../conversation-state"
import { backend } from "../blood/backend"
import type { WebhookResponsePlan } from "../blood/api-webhook-delivery"
import { sha256Hex } from "../control-auth"
import type { Env } from "../env"
import { parseConversationKey } from "../tenancy"
import { ownerIdentity } from "../workspace-owner-identity"
import type { RunReceipt, StoredAutomation } from "./automations"
import { manageHook, type SavedHook } from "./webhook-settings"

const CONSTANTS = backend.webhookDeliveryConstants()

type HookEnv = Pick<Env, "TENANCY" | "VAULT_MASTER_KEY">
type Event = { path: string; deliveryID: string; timestamp: number; body: string }
type Receipt = { digest: string; at: number; runID: string; status: "accepted" | "skipped" | "failed" }

interface Context {
  storage: DurableObjectStorage
  env?: HookEnv
  key?: string
  storageKey: string
  scope(): Promise<AutomationScope | null>
  matches(left: AutomationScope, right: AutomationScope | null): boolean
  withLock<T>(task: () => Promise<T>): Promise<T>
  accept(stored: StoredAutomation, task: string, id: string): Promise<RunReceipt>
  bounded(runs: RunReceipt[]): Promise<RunReceipt[]>
}

function responsePlan(plan: WebhookResponsePlan) {
  return webhookResponse(plan.body, plan.status)
}

const denied = () => responsePlan(backend.webhookErrorPlan("denied"))

async function rateLimited(txn: DurableObjectTransaction, now: number) {
  const recent = await txn.get<number[]>(CONSTANTS.rateKey) ?? []
  const plan = backend.webhookRatePlan(recent, now)
  if (plan.limited) return true
  await txn.put(CONSTANTS.rateKey, plan.next)
  return false
}

/** Delete an amortized bounded batch. An expired delivery ID may already have a new receipt. */
async function expire(txn: DurableObjectTransaction, now: number) {
  const range = backend.webhookExpireRange(now)
  const batch = await txn.list<string>({ prefix: range.prefix, end: range.end, limit: range.limit })
  if (!batch.size) return
  const records = await txn.get<Receipt>(Array.from(batch.values()))
  const keys = [...batch.keys()]
  await txn.delete(backend.webhookExpireKeys(now, keys, [...records]))
}

function acknowledgement(receipt: Receipt, replayed: boolean) {
  return responsePlan(backend.webhookAckPlan(receipt, replayed))
}

function duplicate(stored: StoredAutomation, prior: Receipt, digest: string, now: number) {
  const plan = backend.webhookDuplicatePlan(stored, prior, digest, now)
  if (plan.runIndex !== null && plan.duplicates !== null && plan.duplicateAt !== null) {
    const run = stored.runs[plan.runIndex]
    if (run) {
      run.webhookDuplicates = plan.duplicates
      run.webhookLastDuplicateAt = plan.duplicateAt
    }
  }
  return responsePlan(plan.response)
}

function evaluate(body: string, hook: SavedHook, enabled: boolean) {
  return backend.webhookEvaluate(body, hook, enabled)
}

async function run(context: Context, stored: StoredAutomation, hook: SavedHook, event: Event): Promise<RunReceipt> {
  const mapped = evaluate(event.body, hook, stored.rule.enabled)
  if (!mapped.hasData) {
    return backend.webhookBlockedEntry<RunReceipt>(stored, {
      runID: crypto.randomUUID(), at: Date.now(), status: mapped.status, reason: mapped.reason,
    })
  }
  const plan = backend.webhookTaskPlan(stored.rule.task, hook.event, mapped.data)
  return context.accept(stored, plan.task, await sha256Hex(event.deliveryID))
}

async function receive(context: Context, txn: DurableObjectTransaction, stored: StoredAutomation, event: Event) {
  const hook = stored.webhook
  const now = Date.now()
  if (!hook || !backend.webhookReceiveGate(hook, event.path, event.timestamp, now)) return denied()
  if (await rateLimited(txn, now)) return responsePlan(backend.webhookErrorPlan("rate"))
  const [id, digest] = await Promise.all([sha256Hex(event.deliveryID), sha256Hex(event.body), expire(txn, now)])
  const key = backend.webhookReceiptKey(stored.rule.ruleID, id)
  const prior = await txn.get<Receipt>(key)
  if (prior && backend.webhookReceiptLive(prior, now)) {
    const result = duplicate(stored, prior, digest, now)
    await txn.put(context.storageKey, stored)
    return result
  }
  const entry = await run(context, stored, hook, event)
  const receipt = backend.webhookReceipt({ digest, at: now, runID: entry.runID, entryStatus: entry.status })
  stored.runs = await context.bounded([...stored.runs, entry])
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
