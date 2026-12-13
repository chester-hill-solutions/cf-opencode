import { createHash } from "node:crypto"
import type { KeyValueStorage } from "./state"
import { STATE_VERSION, type ConversationState } from "./conversation-state"
import type { WorkOrder } from "./work-order"
import type { TurnBeginResult, TurnRecord } from "./turns"
import { isTerminalTurn, reconcileLostQueueTurn, TURN_KEY_WINDOW_MS } from "./turn-policy"

const RECEIPT = "submissionReceipt:"
const EXPIRY = "submissionExpiry:"
export const TURN_REPLY_PREFIX = "turnReply:"
export const TURN_WORK_ORDER_PREFIX = "turnWorkOrder:"

export const TURN_ARCHIVE_PREFIXES = [TURN_REPLY_PREFIX, TURN_WORK_ORDER_PREFIX, RECEIPT, EXPIRY] as const

export function keyFingerprint(key: string): string {
  return createHash("sha256").update(JSON.stringify(key)).digest("hex")
}

export function protectedKey(turn: TurnRecord | undefined, at: number, now: number) {
  return now - at < TURN_KEY_WINDOW_MS || Boolean(turn && !isTerminalTurn(turn.state))
}

type ArchivedWorkOrder = { turnID: string; order: WorkOrder }
type Receipt = Pick<TurnRecord, "id" | "digest" | "delivery" | "state" | "acceptedAt" | "finishedAt" | "admissionFailure" | "cancellation" | "startedAt">
type Replay = Exclude<TurnBeginResult, { kind: "created" }>

// Only pruned identities live here. The conversation's own storage is the scope.
export async function archivedTurn(storage: KeyValueStorage, key: string, digest: string, now: number): Promise<Replay | undefined> {
  const turn = await storage.get<Receipt>(RECEIPT + keyFingerprint(key))
  if (turn === undefined) return undefined
  if (!turn.id || !turn.digest || !Number.isSafeInteger(turn.acceptedAt)) throw new Error("Invalid submission receipt")
  if (!protectedKey(turn, turn.acceptedAt, now)) return undefined
  return turn.digest === digest ? { kind: "replayed", turn } : { kind: "conflict", turnID: turn.id }
}

const timestamp = (at: number) => String(at).padStart(16, "0")

function cancellationReceipt(turn: TurnRecord) {
  if (!turn.cancellation) return undefined
  const { requested, observedStop, settled, verified } = turn.cancellation
  return { requested, observedStop, settled, verified }
}

function saveReceipt(storage: KeyValueStorage, turn: TurnRecord, fingerprint: string, now: number) {
  const { id, digest, state, acceptedAt, delivery, startedAt, finishedAt, admissionFailure } = turn
  if (!protectedKey(turn, acceptedAt, now)) return []
  const receipt: Receipt = { id, digest, state, acceptedAt, delivery, startedAt, finishedAt, admissionFailure, cancellation: cancellationReceipt(turn) }
  const writes = [storage.put(RECEIPT + fingerprint, receipt)]
  if (isTerminalTurn(state)) {
    writes.push(storage.put(EXPIRY + timestamp(acceptedAt + TURN_KEY_WINDOW_MS) + ":" + fingerprint, id))
  }
  return writes
}

// Issue the receipt writes in the same SQLite batch as state and detail removal.
export async function writeState(storage: KeyValueStorage, previous: ConversationState, next: ConversationState,
  { workOrder, prune }: { workOrder?: ArchivedWorkOrder; prune?: boolean }) {
  await Promise.all([
    storage.put("state", { ...next, stateVersion: STATE_VERSION }),
    ...archiveChanges(storage, previous, next, Boolean(prune)),
    ...(workOrder ? [storage.put(TURN_WORK_ORDER_PREFIX + workOrder.turnID, workOrder.order)] : []),
  ])
}

// Explicit abandonment releases its identity. Only the admission sweep archives it.
function archiveChanges(storage: KeyValueStorage, previous: ConversationState, next: ConversationState, pruning: boolean) {
  if (!previous.turns || previous.turns === next.turns) return []
  const retained = new Set(next.turns?.map(turn => turn.id))
  const removed = previous.turns.filter(turn => !retained.has(turn.id))
  if (!removed.length) return []
  const keyed = new Map(Object.entries(previous.turnKeys ?? {}).map(([key, value]) => [value.turnID, key]))
  const now = Date.now()
  return removed.flatMap(turn => {
    const writes: Promise<unknown>[] = [storage.delete(TURN_REPLY_PREFIX + turn.id)]
    if (turn.hasWorkOrder) writes.push(storage.delete(TURN_WORK_ORDER_PREFIX + turn.id))
    const key = keyed.get(turn.id)
    const fingerprint = turn.replayKey?.fingerprint ?? (key && keyFingerprint(key))
    if (pruning && fingerprint) {
      writes.push(...saveReceipt(storage, reconcileLostQueueTurn(previous, turn), fingerprint, now))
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
