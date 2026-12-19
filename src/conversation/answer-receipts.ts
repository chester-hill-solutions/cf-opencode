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
export const ANSWER_INTENT_PREFIX = "answerIntent:"
export const ANSWER_INTENT_LIMIT = 64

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

export interface AnswerIntent {
  schemaVersion: 1
  receiptID: string
  requestID: string
  idempotencyKey: string
  requestDigest: string
  actor: AnswerReceiptActor
  turnID: string | null
  sessionID: string | null
  startedAt: number
  expiresAt: number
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
  answer: unknown
}): Promise<string> {
  return sha256Hex(JSON.stringify(["answer-request-v2", input.scope, input.requestID, canonical(input.answer)]))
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

function validTimedEnvelope(value: Record<string, unknown>): boolean {
  if (!validReceiptActor(value.actor)) return false
  if (value.turnID !== null && typeof value.turnID !== "string") return false
  return value.sessionID === null || typeof value.sessionID === "string"
}

function isStoredAnswerReceipt(value: unknown): value is StoredAnswerReceipt {
  if (!isObject(value) || !validReceiptStrings(value)) return false
  if (!validTimedEnvelope(value)) return false
  return typeof value.acceptedAt === "number" && typeof value.expiresAt === "number"
}

export function parseAnswerReceipt(value: unknown): AnswerReceipt | undefined {
  if (!isObject(value) || value.schemaVersion !== 1) return undefined
  if (!isStoredAnswerReceipt(value)) return undefined
  return { ...value, schemaVersion: 1 }
}

function validIntentStrings(value: Record<string, unknown>): boolean {
  return typeof value.receiptID === "string" && typeof value.requestID === "string" &&
    typeof value.idempotencyKey === "string" && typeof value.requestDigest === "string"
}

function isAnswerIntent(value: unknown): value is AnswerIntent {
  if (!isObject(value) || value.schemaVersion !== 1 || !validIntentStrings(value)) return false
  if (!validTimedEnvelope(value)) return false
  return typeof value.startedAt === "number" && typeof value.expiresAt === "number"
}

export function parseAnswerIntent(value: unknown): AnswerIntent | undefined {
  return isAnswerIntent(value) ? value : undefined
}

function intentKey(receiptID: string): string {
  return ANSWER_INTENT_PREFIX + receiptID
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

export async function readAnswerIntent(
  storage: KeyValueStorage,
  requestID: string,
  idempotencyKey: string,
  now = Date.now(),
): Promise<AnswerIntent | undefined> {
  const receiptID = await receiptIDFor(requestID, idempotencyKey)
  const intent = parseAnswerIntent(await storage.get(intentKey(receiptID)))
  if (!intent || intent.receiptID !== receiptID || intent.requestID !== requestID || intent.idempotencyKey !== idempotencyKey) {
    return undefined
  }
  if (intent.expiresAt <= now) {
    await storage.delete(intentKey(receiptID)).catch(() => {})
    return undefined
  }
  return intent
}

type TimedRow = { key: string; at: number; expiresAt: number }

async function pruneTimedRows<T>(input: {
  storage: KeyValueStorage
  prefix: string
  limit: number
  parse: (value: unknown) => T | undefined
  stamp: (value: T) => { at: number; expiresAt: number }
  now: number
}): Promise<void> {
  if (!hasList(input.storage)) return
  const rows = await input.storage.list<unknown>({ prefix: input.prefix, limit: input.limit + 16 })
  const valid = [...rows.entries()].flatMap(([key, value]) => {
    const parsed = input.parse(value)
    return parsed ? [{ key, ...input.stamp(parsed) }] : []
  }).sort((left, right) => left.at - right.at) as TimedRow[]
  const keep = valid.filter(row => row.expiresAt > input.now).slice(-input.limit)
  const keepKeys = new Set(keep.map(row => row.key))
  const dropped = [...rows.keys()].filter(key => !keepKeys.has(key))
  await Promise.all(dropped.map(key => input.storage.delete(key)))
}

async function pruneAnswerReceipts(storage: KeyValueStorage, now: number): Promise<void> {
  await pruneTimedRows({ storage, prefix: ANSWER_RECEIPT_PREFIX, limit: ANSWER_RECEIPT_LIMIT, parse: parseAnswerReceipt,
    stamp: receipt => ({ at: receipt.acceptedAt, expiresAt: receipt.expiresAt }), now })
}

async function pruneAnswerIntents(storage: KeyValueStorage, now: number): Promise<void> {
  await pruneTimedRows({ storage, prefix: ANSWER_INTENT_PREFIX, limit: ANSWER_INTENT_LIMIT, parse: parseAnswerIntent,
    stamp: intent => ({ at: intent.startedAt, expiresAt: intent.expiresAt }), now })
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

export async function beginAnswerIntent(storage: KeyValueStorage, input: {
  requestID: string
  idempotencyKey: string
  requestDigest: string
  actor: AnswerReceiptActor
  turnID?: string | null
  sessionID?: string | null
  now?: number
}): Promise<AnswerIntent> {
  const receiptID = await receiptIDFor(input.requestID, input.idempotencyKey)
  const startedAt = input.now ?? Date.now()
  const intent: AnswerIntent = {
    schemaVersion: 1,
    receiptID,
    requestID: input.requestID,
    idempotencyKey: input.idempotencyKey,
    requestDigest: input.requestDigest,
    actor: input.actor,
    turnID: input.turnID ?? null,
    sessionID: input.sessionID ?? null,
    startedAt,
    expiresAt: startedAt + ANSWER_RECEIPT_RETENTION_MS,
  }
  await pruneAnswerIntents(storage, startedAt)
  await storage.put(intentKey(receiptID), intent)
  return intent
}

export async function clearAnswerIntent(storage: KeyValueStorage, requestID: string, idempotencyKey: string): Promise<void> {
  const receiptID = await receiptIDFor(requestID, idempotencyKey)
  await storage.delete(intentKey(receiptID))
}

export async function priorAnswerReceipt(input: {
  storage: KeyValueStorage
  scope: string
  requestID: string
  answerKey?: string
  input: unknown
  actor: AnswerReceiptActor
  now?: number
}): Promise<{ requestDigest?: string; response?: Response }> {
  if (!input.answerKey) return {}
  const [requestDigest, prior, intent] = await Promise.all([
    answerRequestDigest({ scope: input.scope, requestID: input.requestID, answer: input.input }),
    readAnswerReceipt(input.storage, input.requestID, input.answerKey, input.now),
    readAnswerIntent(input.storage, input.requestID, input.answerKey, input.now),
  ])
  if (prior) {
    const sameActor = prior.actor.kind === input.actor.kind && prior.actor.id === input.actor.id
    if (sameActor && prior.requestDigest === requestDigest) {
      return {
        requestDigest,
        response: Response.json({ ok: true, accepted: true, replayed: true, answer: answerAck(prior, true) },
          { headers: { "x-aboiteau-answer-ack": prior.ackDigest } }),
      }
    }
    return { requestDigest, response: Response.json({ ok: false, error: "idempotency_conflict" }, { status: 409 }) }
  }
  if (intent) {
    const sameActor = intent.actor.kind === input.actor.kind && intent.actor.id === input.actor.id
    return {
      requestDigest,
      response: sameActor && intent.requestDigest === requestDigest
        ? Response.json({ ok: false, error: "answer_ack_pending" }, { status: 503 })
        : Response.json({ ok: false, error: "idempotency_conflict" }, { status: 409 }),
    }
  }
  return { requestDigest }
}

export async function beginKeyedIntent(input: {
  storage: KeyValueStorage
  scope: string
  requestID: string
  answerKey?: string
  requestDigest?: string
  actor: AnswerReceiptActor
  turnID: string | null
  sessionID: string | null
}): Promise<boolean> {
  if (!input.answerKey) return true
  if (!input.requestDigest) return false
  try {
    await beginAnswerIntent(input.storage, {
      requestID: input.requestID, idempotencyKey: input.answerKey, requestDigest: input.requestDigest,
      actor: input.actor, turnID: input.turnID, sessionID: input.sessionID,
    })
    return true
  } catch {
    return false
  }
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

export interface FinalizeAcceptedAnswerInput {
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
}

/** Persist the scoped answer receipt and delegation event, then answer acceptably. */
export async function finalizeAcceptedAnswer(input: FinalizeAcceptedAnswerInput): Promise<Response> {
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

/** A keyed receipt persistence failure is typed and retry-safe instead of an uncaught 500. */
export async function finalizeAcceptedAnswerSafely(input: FinalizeAcceptedAnswerInput): Promise<Response> {
  try {
    const response = await finalizeAcceptedAnswer(input)
    if (input.idempotencyKey) await clearAnswerIntent(input.storage, input.requestID, input.idempotencyKey).catch(() => undefined)
    return response
  } catch {
    return Response.json({ ok: false, error: "answer_ack_pending" }, { status: 503 })
  }
}

/** Serializes concurrent answers with the same request/idempotency token in one DO instance. */
export class AnswerKeyedGate {
  private readonly flights = new Map<string, Promise<Response>>()

  async run(key: string, task: () => Promise<Response>): Promise<Response> {
    const existing = this.flights.get(key)
    if (existing) {
      await existing.catch(() => undefined)
      return task()
    }
    const flight = task()
    this.flights.set(key, flight)
    try {
      return await flight
    } finally {
      if (this.flights.get(key) === flight) this.flights.delete(key)
    }
  }
}

export function answerReceiptActor(caller?: TrustedCaller): AnswerReceiptActor {
  return { kind: caller?.kind ?? "unknown", id: caller?.id ?? null, route: caller?.route ?? "unknown" }
}

export function answerDecisionSummary(input: { kind: string; decision?: unknown }): { kind: "permission" | "question"; decision?: string } {
  return input.kind === "question" ? { kind: "question" } : { kind: "permission", decision: String(input.decision) }
}
