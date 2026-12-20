import type { KeyValueStorage } from "./state"
import { canonicalJson } from "./accountability/canonical"
import { isApiKeyCaller, type TrustedCaller } from "./caller-context"
import { DELEGATION_POLICY_REVISION, type DelegationEnvelope } from "./delegation"
import { hasList } from "./list-storage"
import { parseConversationKey } from "./tenancy"
import type { TurnRecord } from "./turns"

/**
 * Append-only delegation record owned by the Conversation DO.
 *
 * The record is minted by the Worker/MCP adapter from the authenticated API-key
 * capability actor and stored beside the existing turn, question, cancellation
 * and accounting records. It is not a second task engine or budget authority.
 * Records keep actor, issuer/recipient, authority, policy revision and the
 * normalized envelope. Events never carry transcripts, answers, prompts,
 * recovery data or secrets; they keep only actor, decision and policy revision
 * for #801 export.
 */

export const DELEGATION_RECORD_PREFIX = "delegationRecord:"
export const DELEGATION_EVENT_PREFIX = "delegationEvent:"
export const DELEGATION_EVENT_LIMIT = 64
export const DELEGATION_EXPORT_LIMIT = 128

export interface DelegationRetention {
  turnCount: number
  turnWindowMs: number
  keyWindowMs: number
}

export interface DelegationRecord {
  schemaVersion: 1
  delegationID: string
  conversation: string
  turnID: string
  digest: string
  issuedAt: number
  expiresAt: number
  retention: DelegationRetention
  policyRevision: { schemaVersion: 1; id: typeof DELEGATION_POLICY_REVISION }
  authority: {
    actorKind: "api_key"
    directorClaim: "not_claimed"
    delegationChain: "unsupported_pending_G1_805"
  }
  actor: TrustedCaller
  issuer: TrustedCaller
  recipient: { conversation: string; tenantID: string; agentID: string | null; scopeKind: string }
  envelope: DelegationEnvelope
}

export type DelegationEventType = "issued" | "question_answered" | "cancel_requested"

export interface DelegationDecisionSummary {
  requestID?: string
  kind: "issued" | "permission" | "question" | "cancel"
  outcome: "issued" | "accepted" | "requested"
  decision?: string
  receiptID?: string
}

export interface DelegationEvent {
  schemaVersion: 1
  eventID: string
  delegationID: string
  turnID: string
  type: DelegationEventType
  at: number
  actor: TrustedCaller
  policyRevision: { schemaVersion: 1; id: typeof DELEGATION_POLICY_REVISION }
  decision: DelegationDecisionSummary
}

export interface CreateDelegationRecordInput {
  conversation: string
  turnID: string
  digest: string
  acceptedAt: number
  actor: TrustedCaller
  tenantID: string
  agentID: string | null
  scopeKind: string
  retention: DelegationRetention
  envelope: DelegationEnvelope
}

export function delegationIDForTurn(turnID: string): string {
  return "dg_" + turnID.replace(/^turn_/, "")
}

export function createDelegationRecord(input: CreateDelegationRecordInput): DelegationRecord {
  return {
    schemaVersion: 1,
    delegationID: delegationIDForTurn(input.turnID),
    conversation: input.conversation,
    turnID: input.turnID,
    digest: input.digest,
    issuedAt: input.acceptedAt,
    expiresAt: input.acceptedAt + input.retention.turnWindowMs,
    retention: input.retention,
    policyRevision: { schemaVersion: 1, id: DELEGATION_POLICY_REVISION },
    authority: {
      actorKind: "api_key",
      directorClaim: "not_claimed",
      delegationChain: "unsupported_pending_G1_805",
    },
    actor: input.actor,
    issuer: input.actor,
    recipient: {
      conversation: input.conversation,
      tenantID: input.tenantID,
      agentID: input.agentID,
      scopeKind: input.scopeKind,
    },
    envelope: input.envelope,
  }
}

export function delegationRecordKey(turnID: string): string {
  return DELEGATION_RECORD_PREFIX + turnID
}

function eventKey(turnID: string, at: number, eventID: string): string {
  return DELEGATION_EVENT_PREFIX + turnID + ":" + String(at).padStart(16, "0") + ":" + eventID
}

export function issuedDelegationEvent(record: DelegationRecord): DelegationEvent {
  return {
    schemaVersion: 1,
    eventID: "de_" + record.turnID + "_issued",
    delegationID: record.delegationID,
    turnID: record.turnID,
    type: "issued",
    at: record.issuedAt,
    actor: record.actor,
    policyRevision: record.policyRevision,
    decision: { kind: "issued", outcome: "issued" },
  }
}

/** Entries written in the same state batch as the turn and queue receipt. */
export function delegationWriteEntries(record: DelegationRecord): Array<[string, unknown]> {
  const event = issuedDelegationEvent(record)
  return [
    [delegationRecordKey(record.turnID), record],
    [eventKey(record.turnID, event.at, event.eventID), event],
  ]
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function hasRecordHeader(value: Record<string, unknown>): boolean {
  return value.schemaVersion === 1 && typeof value.turnID === "string" &&
    typeof value.delegationID === "string" && typeof value.conversation === "string" &&
    typeof value.issuedAt === "number" && typeof value.expiresAt === "number"
}

function hasRecordActor(value: Record<string, unknown>): boolean {
  const actor = value.actor
  return isObject(actor) && actor.kind === "api_key" && typeof actor.id === "string" &&
    isObject(value.issuer) && isObject(value.recipient) && isObject(value.authority) &&
    isObject(value.policyRevision) && isObject(value.retention)
}

function hasRecordEnvelope(value: Record<string, unknown>): boolean {
  return isObject(value.envelope) && value.envelope.version === 1
}

function isDelegationRecord(value: unknown): value is DelegationRecord {
  if (!isObject(value)) return false
  return hasRecordHeader(value) && hasRecordActor(value) && hasRecordEnvelope(value)
}

export function parseDelegationRecord(value: unknown, turnID?: string): DelegationRecord | undefined {
  if (!isDelegationRecord(value)) return undefined
  return turnID === undefined || value.turnID === turnID ? value : undefined
}

/** Bind retained issuance to the actual turn and conversation executor before projecting it. */
function matchesRetainedIssuance(record: DelegationRecord, turn: TurnRecord): boolean {
  return record.turnID === turn.id && record.digest === turn.digest && record.issuedAt === turn.acceptedAt &&
    record.delegationID === delegationIDForTurn(turn.id)
}

function matchesRetainedAuthority(record: DelegationRecord): boolean {
  return record.policyRevision.schemaVersion === 1 && record.policyRevision.id === DELEGATION_POLICY_REVISION &&
    record.authority.actorKind === "api_key" && record.authority.directorClaim === "not_claimed" &&
    record.authority.delegationChain === "unsupported_pending_G1_805" && isApiKeyCaller(record.actor) &&
    canonicalJson(record.actor) === canonicalJson(record.issuer)
}

function matchesRecipientScope(record: DelegationRecord): boolean {
  const actorScope = record.actor.scope
  return record.recipient.scopeKind === actorScope?.kind && record.recipient.tenantID === actorScope?.tenantID &&
    (actorScope?.kind !== "agent" || record.recipient.agentID === actorScope.agentID)
}

function matchesExecutorConversation(record: DelegationRecord): boolean {
  const recipientAgent = parseConversationKey(record.conversation)
  return record.recipient.conversation === record.conversation &&
    recipientAgent !== undefined && recipientAgent.tenantID === record.recipient.tenantID && recipientAgent.agentID === record.recipient.agentID
}

export function delegationRecordMatchesTurn(record: DelegationRecord, turn: TurnRecord): boolean {
  return matchesRetainedIssuance(record, turn) && matchesRetainedAuthority(record) &&
    matchesRecipientScope(record) && matchesExecutorConversation(record)
}

function validEventHeader(value: Record<string, unknown>): boolean {
  if (value.schemaVersion !== 1) return false
  if (typeof value.eventID !== "string") return false
  if (typeof value.delegationID !== "string") return false
  if (typeof value.turnID !== "string") return false
  if (typeof value.at !== "number") return false
  if (!isObject(value.actor)) return false
  return isObject(value.decision)
}

function validEventType(value: unknown): boolean {
  return value === "issued" || value === "question_answered" || value === "cancel_requested"
}

function isDelegationEvent(value: unknown): value is DelegationEvent {
  if (!isObject(value)) return false
  if (!validEventHeader(value)) return false
  return validEventType(value.type)
}

export function parseDelegationEvent(value: unknown): DelegationEvent | undefined {
  return isDelegationEvent(value) ? value : undefined
}

export async function readDelegationRecord(storage: KeyValueStorage | undefined, turnID: string): Promise<DelegationRecord | undefined> {
  if (!storage) return undefined
  return parseDelegationRecord(await storage.get(delegationRecordKey(turnID)), turnID)
}

/** A reader cannot replace the issuing principal by substituting both actor fields. */
export async function readIssuedDelegation(storage: KeyValueStorage | undefined, turnID: string) {
  if (!storage) return
  const record = await readDelegationRecord(storage, turnID)
  if (!record) return
  const expected = issuedDelegationEvent(record)
  const issued = await storage.get(eventKey(turnID, expected.at, expected.eventID))
  return issued && canonicalJson(issued) === canonicalJson(expected) ? record : undefined
}

export async function deleteDelegationRecord(storage: KeyValueStorage, record: DelegationRecord): Promise<void> {
  await Promise.all([
    storage.delete(delegationRecordKey(record.turnID)),
    storage.delete(eventKey(record.turnID, record.issuedAt, "de_" + record.turnID + "_issued")),
  ])
}

export async function appendDelegationEvent(
  storage: KeyValueStorage,
  turnID: string,
  input: {
    type: Exclude<DelegationEventType, "issued">
    actor: TrustedCaller
    decision: DelegationDecisionSummary
    at?: number
  },
): Promise<DelegationEvent | undefined> {
  const record = await readDelegationRecord(storage, turnID)
  if (!record) return undefined
  const at = input.at ?? Date.now()
  const event: DelegationEvent = {
    schemaVersion: 1,
    eventID: "de_" + crypto.randomUUID(),
    delegationID: record.delegationID,
    turnID: record.turnID,
    type: input.type,
    at,
    actor: input.actor,
    policyRevision: record.policyRevision,
    decision: input.decision,
  }
  await storage.put(eventKey(turnID, at, event.eventID), event)
  await pruneDelegationEvents(storage, turnID)
  return event
}

export async function listDelegationEvents(storage: KeyValueStorage | undefined, turnID?: string): Promise<DelegationEvent[]> {
  if (!storage || !hasList(storage)) return []
  const prefix = DELEGATION_EVENT_PREFIX + (turnID ?? "")
  const rows = await storage.list<unknown>({ prefix, limit: DELEGATION_EVENT_LIMIT + 8 })
  return [...rows.entries()]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([, value]) => parseDelegationEvent(value))
    .filter((event): event is DelegationEvent => Boolean(event))
    .slice(-DELEGATION_EVENT_LIMIT)
}

async function pruneDelegationEvents(storage: KeyValueStorage, turnID: string): Promise<void> {
  if (!hasList(storage)) return
  const rows = await storage.list<unknown>({ prefix: DELEGATION_EVENT_PREFIX + turnID + ":", limit: DELEGATION_EVENT_LIMIT + 16 })
  const excess = [...rows.keys()].sort().slice(0, Math.max(0, rows.size - DELEGATION_EVENT_LIMIT))
  await Promise.all(excess.map(key => storage.delete(key)))
}

/** Remove expired records on the next delegation write; retention is bounded. */
async function removeExpiredDelegation(storage: KeyValueStorage, key: string, record: DelegationRecord): Promise<boolean> {
  const events = hasList(storage)
    ? await storage.list<unknown>({ prefix: DELEGATION_EVENT_PREFIX + record.turnID + ":", limit: DELEGATION_EVENT_LIMIT + 16 })
    : new Map<string, unknown>()
  await Promise.all([...events.keys()].map(eventKey => storage.delete(eventKey)))
  return storage.delete(key)
}

export async function pruneExpiredDelegationRecords(storage: KeyValueStorage, now = Date.now()): Promise<number> {
  if (!hasList(storage)) return 0
  const rows = await storage.list<unknown>({ prefix: DELEGATION_RECORD_PREFIX, limit: 128 })
  const expired = [...rows.entries()].flatMap(([key, value]) => {
    const record = parseDelegationRecord(value)
    return record && record.expiresAt <= now ? [{ key, record }] : []
  })
  const removed = await Promise.all(expired.map(({ key, record }) => removeExpiredDelegation(storage, key, record)))
  return removed.filter(Boolean).length
}

/** Bounded #801-facing export: records and events only, never transcripts or recovery data. */
export async function exportDelegationLedger(storage: KeyValueStorage): Promise<{ records: DelegationRecord[]; events: DelegationEvent[] }> {
  if (!hasList(storage)) return { records: [], events: [] }
  const [recordRows, eventRows] = await Promise.all([
    storage.list<unknown>({ prefix: DELEGATION_RECORD_PREFIX, limit: DELEGATION_EXPORT_LIMIT }),
    storage.list<unknown>({ prefix: DELEGATION_EVENT_PREFIX, limit: DELEGATION_EXPORT_LIMIT }),
  ])
  const records = [...recordRows.values()].map(value => parseDelegationRecord(value)).filter((value): value is DelegationRecord => Boolean(value))
  const events = [...eventRows.entries()].sort(([left], [right]) => left.localeCompare(right))
    .map(([, value]) => parseDelegationEvent(value)).filter((value): value is DelegationEvent => Boolean(value))
  return { records, events }
}
