import { z } from "zod"
import type { ConversationState, KeyValueStorage } from "../state"
import { isTerminalTurn, reconcileLostQueueTurn, TURN_KEY_WINDOW_MS } from "../turn-policy"
import { keyFingerprint, UNRESOLVED_CONTROL_PREFIX } from "../turn-receipts"

const RECEIPT = "controlReceipt:"
const EXPIRY = "controlExpiry:"
export const CONTROL_PREFIXES = [RECEIPT, EXPIRY] as const

const time = z.number().int().nonnegative()
const target = z.strictObject({
  turnID: z.string().min(1).optional(),
  sessionID: z.string().min(1),
  runStartedAt: time.nullable(),
  reservationID: z.string().min(1).nullable(),
  requestedAt: time,
})

const base = {
  schemaVersion: z.literal(1),
  generation: z.string().uuid(),
  digest: z.string().regex(/^[0-9a-f]{64}$/),
  status: z.enum(["requested", "acknowledged"]),
  target,
}

const queue = z.strictObject({
  id: z.string().min(1), position: z.number().int().positive(), depth: z.number().int().positive(),
}).refine(item => item.position <= item.depth)
const receipt = z.discriminatedUnion("delivery", [
  z.strictObject({ ...base, delivery: z.literal("steer") }),
  z.strictObject({ ...base, delivery: z.literal("interrupt"), queue }),
])

export type ControlTarget = z.infer<typeof target>
export type ControlReceipt = z.infer<typeof receipt>
export type ControlIdentity = { key: string; digest: string }

export function interruptTarget(state: ConversationState & { sessionID: string }): ControlTarget {
  return {
    ...(state.turnID ? { turnID: state.turnID } : {}),
    sessionID: state.sessionID,
    runStartedAt: validTime(state.runStartedAt) ? state.runStartedAt : null,
    reservationID: state.budgetReservation?.reservationID ?? null,
    requestedAt: Date.now(),
  }
}

export function sameTurn(intent: ControlTarget, target: ControlTarget): boolean {
  return intent.sessionID === target.sessionID && (intent.runStartedAt ?? null) === target.runStartedAt &&
    (intent.reservationID ?? null) === target.reservationID && (intent.turnID === undefined || intent.turnID === target.turnID)
}

export function validTime(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
}

export interface ControlPersistence extends Pick<KeyValueStorage, "get" | "put"> {
  list?(options: { start: string; end: string; limit: number }): Promise<Map<string, unknown>>
  delete?(key: string): Promise<boolean>
}

export interface ControlStorage extends ControlPersistence {
  transaction<T>(task: (txn?: KeyValueStorage) => Promise<T>): Promise<T>
}

const timestamp = (at: number) => String(at).padStart(16, "0")

async function expired(storage: Pick<KeyValueStorage, "get">, row: ControlReceipt, now: number) {
  // A crash or lost runtime acknowledgement can never release a control.
  if (row.status !== "acknowledged" || now - row.target.requestedAt < TURN_KEY_WINDOW_MS) return false
  if (row.delivery === "steer") return true
  const state = await storage.get<ConversationState>("state")
  if (state && followUpPending(state, row.queue.id)) return false
  return await storage.get(UNRESOLVED_CONTROL_PREFIX + row.queue.id) === undefined
}

function followUpPending(state: ConversationState, queueID: string) {
  if (state.queue?.some(entry => entry.id === queueID)) return true
  const followUp = state.turns?.find(turn => turn.queueID === queueID)
  return followUp && !isTerminalTurn(reconcileLostQueueTurn(state, followUp).state)
}

export async function readControl(storage: Pick<KeyValueStorage, "get">, key: string, now = Date.now()) {
  const raw = await storage.get(RECEIPT + keyFingerprint(key))
  if (raw === undefined) return undefined
  const row = receipt.parse(raw)
  return await expired(storage, row, now) ? undefined : row
}

// Queue admission holds the same lock as the control, but both callers may
// have observed a miss before acquiring it. Check again before accepting work.
export async function controlConflict(storage: KeyValueStorage, key: string, now: number) {
  const prior = await readControl(storage, key, now)
  if (prior) return { kind: "conflict" as const, turnID: prior.target.turnID ?? "" }
  return undefined
}

async function sweep(storage: ControlPersistence, now: number) {
  if (!storage.list || !storage.delete) return
  const batch = await storage.list({ start: EXPIRY, end: EXPIRY + timestamp(now + 1), limit: 8 })
  await Promise.all([...batch].map(async ([index, generation]) => {
    const fingerprint = index.slice(index.lastIndexOf(":") + 1)
    const key = RECEIPT + fingerprint
    const current = receipt.safeParse(await storage.get(key))
    if (current.success && current.data.generation === generation && current.data.status === "acknowledged") {
      if (await expired(storage, current.data, now)) await storage.delete?.(key)
      else await storage.put(EXPIRY + timestamp(now + 86_400_000) + ":" + fingerprint, generation)
    }
    await storage.delete?.(index)
  }))
}

/** Called inside the admission transaction, after checking all refusal paths. */
export async function reserveControl(
  storage: ControlPersistence, identity: ControlIdentity, original: ControlTarget, followUp?: z.infer<typeof queue>,
) {
  const row = receipt.parse({
    schemaVersion: 1, generation: crypto.randomUUID(), status: "requested",
    ...(followUp ? { delivery: "interrupt", queue: followUp } : { delivery: "steer" }),
    target: original, digest: identity.digest,
  })
  await sweep(storage, original.requestedAt)
  await storage.put(RECEIPT + keyFingerprint(identity.key), row)
  return row
}

export function acknowledgeControl(
  storage: ControlStorage, key: string, original: ControlReceipt, confirmIntent?: (txn: ControlPersistence) => Promise<boolean>,
) {
  return storage.transaction(async scope => {
    const txn = scope ?? storage
    const current = await readControl(txn, key)
    if (current?.generation !== original.generation || current.status !== "requested") return false
    if (confirmIntent && !await confirmIntent(txn)) return false
    const fingerprint = keyFingerprint(key)
    const expiry = timestamp(original.target.requestedAt + TURN_KEY_WINDOW_MS)
    await Promise.all([
      txn.put(RECEIPT + fingerprint, { ...original, status: "acknowledged" }),
      txn.put(EXPIRY + expiry + ":" + fingerprint, original.generation),
    ])
    return true
  })
}
