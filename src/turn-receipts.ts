import { createHash } from "node:crypto"
import type { KeyValueStorage } from "./state"
import { STATE_VERSION, type ConversationState } from "./conversation-state"
import type { WorkOrder } from "./work-order"
import { delegationWriteEntries, type DelegationRecord } from "./delegation-ledger"
import type { TurnBeginResult, TurnRecord } from "./turns"
import { isTerminalTurn, reconcileLostQueueTurn, TURN_KEY_WINDOW_MS } from "./turn-policy"
import { quotaStopped } from "./work-progress"

const RECEIPT = "submissionReceipt:"
const EXPIRY = "submissionExpiry:"
export const TURN_REPLY_PREFIX = "turnReply:"
export const TURN_WORK_ORDER_PREFIX = "turnWorkOrder:"

export const UNRESOLVED_CONTROL_PREFIX = "controlUnresolved:"
export const UNRESOLVED_HOOK_PREFIX = "hook-unresolved:"
export const TURN_ARCHIVE_PREFIXES = [TURN_REPLY_PREFIX, TURN_WORK_ORDER_PREFIX, RECEIPT, EXPIRY, UNRESOLVED_HOOK_PREFIX, UNRESOLVED_CONTROL_PREFIX] as const

export function keyFingerprint(key: string): string {
  return createHash("sha256").update(JSON.stringify(key)).digest("hex")
}

export function protectedKey(turn: TurnRecord | undefined, at: number, now: number) {
  return now - at < TURN_KEY_WINDOW_MS || Boolean(turn && !isTerminalTurn(turn.state))
}

type ArchivedWorkOrder = { turnID: string; order: WorkOrder }
type Receipt = Pick<TurnRecord, "browserCreator" | "id" | "digest" | "delivery" | "state" | "acceptedAt" | "finishedAt" | "admissionFailure" | "cancellation" | "startedAt" | "observedOutcome">
  & { failureReason?: "operator_abandoned" | "session_missing"; quotaStopReceipt?: "quota_stopped" }
type Replay = Exclude<TurnBeginResult, { kind: "created" }>

// Only pruned identities live here. The conversation's own storage is the scope.
export async function archivedTurn(storage: KeyValueStorage, key: string, digest: string, now: number): Promise<Replay | undefined> {
  const turn = await archivedReceipt(storage, keyFingerprint(key))
  if (!turn || !protectedKey(turn, turn.acceptedAt, now)) return undefined
  return turn.digest === digest ? { kind: "replayed", turn } : { kind: "conflict", turnID: turn.id }
}

export async function archivedReceipt(storage: KeyValueStorage, fingerprint: string) {
  const turn = await storage.get<Receipt>(RECEIPT + fingerprint)
  if (turn === undefined) return undefined
  if (!turn.id || !turn.digest || !Number.isSafeInteger(turn.acceptedAt)) throw new Error("Invalid submission receipt")
  return turn
}

const timestamp = (at: number) => String(at).padStart(16, "0")

function cancellationReceipt(turn: TurnRecord) {
  if (!turn.cancellation) return undefined
  const { requested, observedStop, settled, verified } = turn.cancellation
  return { requested, observedStop, settled, verified }
}

function failureReceipt(turn: TurnRecord): Pick<Receipt, "failureReason" | "quotaStopReceipt"> {
  if (turn.failureReason === "operator_abandoned" || turn.failureReason === "session_missing") return { failureReason: turn.failureReason }
  if (turn.blocked && quotaStopped(turn)) return { quotaStopReceipt: "quota_stopped" }
  return {}
}

function saveReceipt(storage: KeyValueStorage, turn: TurnRecord, fingerprint: string, now: number) {
  const { id, digest, state, acceptedAt, delivery, startedAt, finishedAt, admissionFailure } = turn
  if (!protectedKey(turn, acceptedAt, now)) return []
  const receipt: Receipt = {
    id, digest, state, acceptedAt, delivery, startedAt, finishedAt, admissionFailure,
    cancellation: cancellationReceipt(turn), ...failureReceipt(turn),
  }
  const outcome = turn.observedOutcome
  if (state === "unknown" && (outcome === "completed" || outcome === "failed" || outcome === "unknown")) receipt.observedOutcome = outcome
  if (turn.browserCreator) receipt.browserCreator = turn.browserCreator
  const writes = [storage.put(RECEIPT + fingerprint, receipt)]
  if (isTerminalTurn(state)) {
    writes.push(storage.put(EXPIRY + timestamp(acceptedAt + TURN_KEY_WINDOW_MS) + ":" + fingerprint, id))
  }
  return writes
}

function removedTurns(previous: ConversationState, next: ConversationState) {
  if (!previous.turns || previous.turns === next.turns) return []
  const retained = new Set(next.turns?.map(turn => turn.id))
  return previous.turns.filter(turn => !retained.has(turn.id)).map(turn => reconcileLostQueueTurn(previous, turn))
}

// Keep the portable turn store independent of the Worker automation adapter.
type AutomationRunLink = { trigger: string; turnID?: string; ruleID: string; requestID?: string; runID: string }

// A queue turn can outlive its detail and later its automation history row.
// Preserve only the generation that owns the signed delivery, never the task.
async function webhookMarkers(storage: KeyValueStorage, pending: TurnRecord[]) {
  const ids = new Set(pending.map(turn => turn.id))
  const stored = await storage.get<{ runs: AutomationRunLink[] }>("conversationAutomation")
  const markers = new Map<string, string>()
  for (const run of stored?.runs ?? []) {
    if (run.trigger !== "webhook" || !run.turnID || !ids.has(run.turnID)) continue
    if (!run.requestID || !/^[a-f0-9]{64}$/.test(run.requestID)) throw new Error("Invalid webhook delivery hash")
    const key = UNRESOLVED_HOOK_PREFIX + run.ruleID + ":" + run.requestID
    markers.set(key, run.runID)
  }
  return [...markers]
}

// Finish any lookup before issuing the state, receipt and detail writes together.
export async function writeState(storage: KeyValueStorage, previous: ConversationState, next: ConversationState,
  { workOrder, delegation, prune }: { workOrder?: ArchivedWorkOrder; delegation?: DelegationRecord; prune?: boolean }) {
  const removed = removedTurns(previous, next)
  const pending = prune ? removed.filter(turn => turn.delivery === "queue" && !isTerminalTurn(turn.state)) : []
  const markers = pending.length ? await webhookMarkers(storage, pending) : []
  await Promise.all([
    storage.put("state", { ...next, stateVersion: STATE_VERSION }),
    ...markers.map(([key, runID]) => storage.put(key, runID)),
    ...archiveChanges(storage, previous, removed, Boolean(prune)),
    ...(workOrder ? [storage.put(TURN_WORK_ORDER_PREFIX + workOrder.turnID, workOrder.order)] : []),
    ...(delegation ? delegationWriteEntries(delegation).map(([key, value]) => storage.put(key, value)) : []),
  ])
}

function unresolvedControl(turn: TurnRecord) {
  return turn.controlFollowUp && !isTerminalTurn(turn.state) && turn.queueID
}

// Explicit abandonment releases its identity. Only the admission sweep archives it.
function archiveChanges(storage: KeyValueStorage, previous: ConversationState, removed: TurnRecord[], pruning: boolean) {
  if (!removed.length) return []
  const keyed = new Map(Object.entries(previous.turnKeys ?? {}).map(([key, value]) => [value.turnID, key]))
  const now = Date.now()
  return removed.flatMap(turn => {
    const writes: Promise<unknown>[] = [storage.delete(TURN_REPLY_PREFIX + turn.id)]
    if (turn.hasWorkOrder) writes.push(storage.delete(TURN_WORK_ORDER_PREFIX + turn.id))
    const unresolved = pruning && unresolvedControl(turn)
    if (unresolved) writes.push(storage.put(UNRESOLVED_CONTROL_PREFIX + unresolved, turn.id))
    const key = keyed.get(turn.id)
    const fingerprint = turn.replayKey?.fingerprint ?? (key && keyFingerprint(key))
    if (pruning && fingerprint) {
      writes.push(...saveReceipt(storage, turn, fingerprint, now))
    }
    return writes
  })
}

// Incrementally collect expired rows on admission. Lookups enforce the exact
// time boundary even when the conversation is idle or cleanup is behind.
export async function collectExpired(storage: KeyValueStorage, now: number) {
  if (!("list" in storage) || typeof storage.list !== "function") return
  const expired: Map<string, string> = await storage.list({
    start: EXPIRY, end: EXPIRY + timestamp(now + 1), limit: 16,
  })
  await Promise.all([...expired].map(async ([index, id]) => {
    if (!index.startsWith(EXPIRY)) return
    const key = RECEIPT + index.slice(index.lastIndexOf(":") + 1)
    const current = await storage.get<Receipt>(key)
    // A later use of the same key can outlive an old cleanup marker.
    if (current?.id === id && !protectedKey(current, current.acceptedAt, now)) await storage.delete(key)
    await storage.delete(index)
  }))
}
