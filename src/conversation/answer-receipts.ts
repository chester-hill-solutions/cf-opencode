import type { KeyValueStorage } from "../state"
import { sha256Hex } from "../control-auth"
import { TURN_KEY_WINDOW_MS } from "../turn-policy"
import { appendDelegationEvent } from "../delegation-ledger"
import { hasList } from "../list-storage"
import { UNKNOWN_CALLER, type TrustedCaller } from "../caller-context"

/**
 * Durable, scoped answer acknowledgement for keyed cross-client answers.
 *
 * A successful answer with a client idempotency key writes one receipt and
 * returns a scoped digest. A retry with the same key, body and authenticated
 * actor replays that digest instead of answering twice; a different actor or
 * body conflicts. Unkeyed answers keep their existing 204 contract.
 */

export const ANSWER_RECEIPT_PREFIX = "answerReceipt:"
export const ANSWER_RECEIPT_LIMIT = 64
export const ANSWER_RECEIPT_RETENTION_MS = TURN_KEY_WINDOW_MS

export interface AnswerReceiptActor {
  kind: string
  id: string | null
  route: string
}

export interface AnswerReceipt {
  schemaVersion: 1
  receiptID: string
  requestID: string
  turnID: string | null
  sessionID: string | null
  idempotencyKey: string
  requestDigest: string
  actor: AnswerReceiptActor
  acceptedAt: number
  expiresAt: number
  ackDigest: string
}

export interface AnswerAck {
  schemaVersion: 1
  receiptID: string
  requestID: string
  acceptedAt: string
  expiresAt: string
  digest: string
  disposition: "accepted" | "replayed"
}

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical)
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value as Record<string, unknown>)
      .filter(([, entry]) => entry !== undefined)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, entry]) => [key, canonical(entry)]))
  }
  return value
}

function receiptIDFor(requestID: string, idempotencyKey: string): Promise<string> {
  return sha256Hex(JSON.stringify(["answer-receipt-v1", requestID, idempotencyKey])).then(digest => "ans_" + digest.slice(0, 32))
}

export function answerRequestDigest(input: {
  scope: string
  requestID: string
  turnID?: string | null
  answer: unknown
}): Promise<string> {
  return sha256Hex(JSON.stringify(["answer-request-v1", input.scope, input.requestID, input.turnID ?? null, canonical(input.answer)]))
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function validReceiptActor(value: unknown): value is AnswerReceiptActor {
  if (!isObject(value) || typeof value.kind !== "string" || typeof value.route !== "string") return false
  return value.id === null || typeof value.id === "string"
}

function validReceiptStrings(value: Record<string, unknown>): boolean {
  return typeof value.receiptID === "string" && typeof value.requestID === "string" &&
    typeof value.idempotencyKey === "string" && typeof value.requestDigest === "string" &&
    typeof value.ackDigest === "string"
}

type StoredAnswerReceipt = Omit<AnswerReceipt, "schemaVersion">

function isStoredAnswerReceipt(value: unknown): value is StoredAnswerReceipt {
  if (!isObject(value)) return false
  if (!validReceiptStrings(value)) return false
  if (!validReceiptActor(value.actor)) return false
  if (typeof value.acceptedAt !== "number") return false
  if (typeof value.expiresAt !== "number") return false
  if (value.turnID !== null && typeof value.turnID !== "string") return false
  return value.sessionID === null || typeof value.sessionID === "string"
}

export function parseAnswerReceipt(value: unknown): AnswerReceipt | undefined {
  if (!isObject(value) || value.schemaVersion !== 1) return undefined
  if (!isStoredAnswerReceipt(value)) return undefined
  return { ...value, schemaVersion: 1 }
}

export async function readAnswerReceipt(
  storage: KeyValueStorage,
  requestID: string,
  idempotencyKey: string,
  now = Date.now(),
): Promise<AnswerReceipt | undefined> {
  const receiptID = await receiptIDFor(requestID, idempotencyKey)
  const receipt = parseAnswerReceipt(await storage.get(ANSWER_RECEIPT_PREFIX + receiptID))
  if (!receipt || receipt.receiptID !== receiptID || receipt.requestID !== requestID || receipt.idempotencyKey !== idempotencyKey) {
    return undefined
  }
  if (receipt.expiresAt <= now) {
    await storage.delete(ANSWER_RECEIPT_PREFIX + receiptID).catch(() => {})
    return undefined
  }
  return receipt
}

async function pruneAnswerReceipts(storage: KeyValueStorage, now: number): Promise<void> {
  if (!hasList(storage)) return
  const rows = await storage.list<unknown>({ prefix: ANSWER_RECEIPT_PREFIX, limit: ANSWER_RECEIPT_LIMIT + 16 })
  const valid = [...rows.entries()].flatMap(([key, value]) => {
    const receipt = parseAnswerReceipt(value)
    return receipt ? [{ key, receipt }] : []
  }).sort((left, right) => left.receipt.acceptedAt - right.receipt.acceptedAt)
  const keep = valid.filter(row => row.receipt.expiresAt > now).slice(-ANSWER_RECEIPT_LIMIT)
  const keepKeys = new Set(keep.map(row => row.key))
  const dropped = [...rows.keys()].filter(key => !keepKeys.has(key))
  await Promise.all(dropped.map(key => storage.delete(key)))
}

export async function recordAnswerReceipt(storage: KeyValueStorage, input: {
  scope: string
  requestID: string
  turnID?: string | null
  sessionID?: string | null
  idempotencyKey: string
  requestDigest: string
  actor: AnswerReceiptActor
  now?: number
}): Promise<AnswerReceipt> {
  const receiptID = await receiptIDFor(input.requestID, input.idempotencyKey)
  const acceptedAt = input.now ?? Date.now()
  const turnID = input.turnID ?? null
  const sessionID = input.sessionID ?? null
  const ackDigest = await sha256Hex(JSON.stringify([
    "answer-ack-v1", input.scope, receiptID, input.requestID, turnID, sessionID,
    input.idempotencyKey, input.requestDigest, input.actor.kind, input.actor.id, acceptedAt,
  ]))
  const receipt: AnswerReceipt = {
    schemaVersion: 1,
    receiptID,
    requestID: input.requestID,
    turnID,
    sessionID,
    idempotencyKey: input.idempotencyKey,
    requestDigest: input.requestDigest,
    actor: input.actor,
    acceptedAt,
    expiresAt: acceptedAt + ANSWER_RECEIPT_RETENTION_MS,
    ackDigest,
  }
  await pruneAnswerReceipts(storage, acceptedAt)
  await storage.put(ANSWER_RECEIPT_PREFIX + receiptID, receipt)
  return receipt
}

export function answerAck(receipt: AnswerReceipt, replayed: boolean): AnswerAck {
  return {
    schemaVersion: 1,
    receiptID: receipt.receiptID,
    requestID: receipt.requestID,
    acceptedAt: new Date(receipt.acceptedAt).toISOString(),
    expiresAt: new Date(receipt.expiresAt).toISOString(),
    digest: receipt.ackDigest,
    disposition: replayed ? "replayed" : "accepted",
  }
}

/** Persist the scoped answer receipt and delegation event, then answer acceptably. */
export async function finalizeAcceptedAnswer(input: {
  storage: KeyValueStorage
  stateTurnID: string | undefined
  scope: string
  requestID: string
  turnID: string | null
  sessionID: string
  idempotencyKey?: string
  requestDigest?: string
  actor: AnswerReceiptActor
  caller?: TrustedCaller
  decision: { kind: "permission" | "question"; decision?: string }
  response: Response
}): Promise<Response> {
  const receipt = input.idempotencyKey && input.requestDigest
    ? await recordAnswerReceipt(input.storage, {
      scope: input.scope, requestID: input.requestID, turnID: input.turnID,
      sessionID: input.sessionID, idempotencyKey: input.idempotencyKey,
      requestDigest: input.requestDigest, actor: input.actor, now: Date.now(),
    })
    : undefined
  if (input.stateTurnID) {
    await appendDelegationEvent(input.storage, input.stateTurnID, {
      type: "question_answered",
      actor: input.caller ?? UNKNOWN_CALLER,
      decision: {
        requestID: input.requestID,
        kind: input.decision.kind,
        outcome: "accepted",
        ...(input.decision.decision ? { decision: input.decision.decision } : {}),
        ...(receipt ? { receiptID: receipt.receiptID } : {}),
      },
    }).catch(() => undefined)
  }
  if (!receipt) return input.response
  return Response.json({ ok: true, accepted: true, replayed: false, answer: answerAck(receipt, false) },
    { status: 200, headers: { "x-aboiteau-answer-ack": receipt.ackDigest } })
}

export function answerReceiptActor(caller?: TrustedCaller): AnswerReceiptActor {
  return { kind: caller?.kind ?? "unknown", id: caller?.id ?? null, route: caller?.route ?? "unknown" }
}

export function answerDecisionSummary(input: { kind: string; decision?: unknown }): { kind: "permission" | "question"; decision?: string } {
  return input.kind === "question" ? { kind: "question" } : { kind: "permission", decision: String(input.decision) }
}
