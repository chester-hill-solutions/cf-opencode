import { keyFingerprint, protectedKey } from "./turn-receipts"
import { canTransition, type BudgetReservation, type ConversationState, type SlackTarget } from "./conversation-state"
import type { WorkspaceRevisionBlock, WorkspaceRevisionStatus, WorkspaceRevisionTurn } from "./workspace-revision"
import type { RepositoryInspectionGrant } from "./repository-inspection"
import type { SlackAccessRequester } from "./conversation/requests"
import type { QuotaBlock } from "./tenancy-quota-contract"
import { summarizeNativeExecution, type NativeExecutionSummary } from "./native-execution"
import { isTerminalTurn, type TurnState } from "./turn-policy"
import { quotaStopped } from "./work-progress"

export { isTerminalTurn, reconcileLostQueueTurn, TERMINAL_TURN_STATES, turnDigest, TURN_KEY_WINDOW_MS, type TurnState } from "./turn-policy"

/**
 * Turn records are the caller-facing identity of one accepted request
 * (R1-4a D1). They are bounded and pruned; they carry no prompt text, no
 * credential and no output, so status can be served without reading the
 * workspace.
 */

export type AdmissionFailure = "session_start_retry_limit" | "queue_entry_lost" | "model_unavailable"
export type TurnFailureReason = "execution_failed" | "turn_timed_out" | "operator_abandoned" | "session_missing" | "quota_stopped"

export interface TurnConfiguration {
  settingsVersion?: number
  /** Settings version + image digest + applied flags, captured at dispatch. */
  fingerprint?: string
}

/** Original Slack event identity. It carries no authorization or message content. */
export interface SlackHistorySource {
  key: string
  teamID: string
  user: string
  channel: string
  eventID: string
  ts: string
  threadTs?: string
  isDm: boolean
}

export interface TurnRecord {
  id: string
  state: TurnState
  acceptedAt: number
  startedAt?: number
  finishedAt?: number
  /** Private evidence after disputed runtime expiry. Keep the unresolved key and usage independent. */
  observedOutcome?: "completed" | "failed" | "unknown"
  sessionID?: string
  runtimeGeneration?: string
  /** Queue entry that will become this turn, while it waits. */
  queueID?: string
  /** Private link for a keyed HTTP interrupt that must survive follow-up pruning. */
  controlFollowUp?: true
  delivery: "queue" | "steer" | "interrupt"
  /** Content digest binding an idempotency key to one request. */
  digest: string
  /** Private browser principal, scoped to this tenant and agent at first admission. */
  browserCreator?: string
  /** Private lookup after the bounded key index rolls over. */
  replayKey?: { fingerprint: string; at: number }
  /** Structured details live separately for exact-turn reads. */
  hasWorkOrder?: true
  configuration?: TurnConfiguration
  /** Settings hold owned while the turn can still be charged. */
  reservationID?: string
  /** Durable same-session log watermark captured before dispatch. */
  executionBaseline?: number
  /** Latest bounded OpenCode tool-part timestamp observed during this active turn. */
  lastToolActivityAt?: number
  /** Read-only projection of an unresolved broker charge on a closed turn. */
  repositoryUsageUnknown?: true
  cancellation?: { requested: boolean; observedStop: boolean; settled: boolean; verified?: true; requestedAt?: number; observedAt?: number }
  /** The bot's Slack stop card, retained with this turn until its last update. */
  slackStopNotice?: SlackTarget & { messageTs: string }
  /** Signed Slack actor whose turn may request workspace access. */
  slackAccessRequester?: SlackAccessRequester
  /** Private to this turn. Never infer from a session or a delivery target. */
  slackHistorySource?: SlackHistorySource
  recovery?: { available: boolean; fromTurnID?: string; verifiedAt?: number; restored: boolean }
  revision?: WorkspaceRevisionTurn
  githubReview?: { held: boolean }
  admissionFailure?: AdmissionFailure
  failureReason?: TurnFailureReason
  requestedModel?: string
  appliedModel?: string
  repositoryInspection?: RepositoryInspectionGrant
  /** The embedded host admitted this HTTP turn without a native capability. */
  nativeExecutionExcluded?: true
  /** Named quota/capacity state that blocked or stopped this turn. */
  blocked?: QuotaBlock
}

/** Idempotency key → turn, bounded by `TURN_KEY_LIMIT` with overflow on retained turns. */
export interface TurnKey {
  turnID: string
  digest: string
  at: number
}

export type TurnBeginResult =
  | { kind: "created"; turn: TurnRecord }
  | { kind: "replayed"; turn: TurnRecord }
  | { kind: "conflict"; turnID: string }
  | { kind: "expired" }

/** Newest turns retained regardless of age. */
export const TURN_RETENTION_COUNT = 50
/** A turn younger than this is retained even when older than the count window. */
export const TURN_RETENTION_MS = 72 * 60 * 60 * 1000
/** Maximum number of raw keys in the fast lookup index. */
export const TURN_KEY_LIMIT = 200

export function hasVerifiedStop(turn: TurnRecord | undefined): boolean {
  return turn?.cancellation?.verified === true && turn.cancellation.observedStop
}

export function newTurn(input: {
  delivery: TurnRecord["delivery"]
  digest: string
  state: TurnState
  acceptedAt?: number
  queueID?: string
  settingsVersion?: number
  model?: string
}): TurnRecord {
  return {
    id: `turn_${crypto.randomUUID()}`,
    state: input.state,
    acceptedAt: input.acceptedAt ?? Date.now(),
    delivery: input.delivery,
    digest: input.digest,
    ...(input.queueID ? { queueID: input.queueID } : {}),
    ...(input.model ? { requestedModel: input.model } : {}),
    ...(input.settingsVersion !== undefined
      ? { configuration: { settingsVersion: input.settingsVersion } }
      : {}),
  }
}

/**
 * Keep the newest `TURN_RETENTION_COUNT` turns and everything younger than
 * `TURN_RETENTION_MS` (whichever ends last), plus anything still referenced by
 * the active turn or a queued entry. Pruning a referenced part is the bug class
 * issue #2 reported.
 */
export function retainTurns(
  state: Pick<ConversationState, "turns" | "turnKeys" | "turnID" | "queue">,
  now = Date.now(),
): { turns: TurnRecord[]; turnKeys: Record<string, TurnKey> } {
  const turns = state.turns ?? []
  const referenced = new Set<string>()
  if (state.turnID) referenced.add(state.turnID)
  for (const entry of state.queue ?? []) if (entry.turnID) referenced.add(entry.turnID)
  const newest = new Set(turns.slice(-TURN_RETENTION_COUNT).map((turn) => turn.id))
  const kept = turns.filter((turn) => referenced.has(turn.id) || pendingGitHubReview(turn) ||
    newest.has(turn.id) ||
    now - turn.acceptedAt < TURN_RETENTION_MS)
    .map(turn => expireReplayKey(turn, now))
  const byID = new Map(turns.map(turn => [turn.id, turn]))
  const retained = new Set(kept.map(turn => turn.id))
  const keys = Object.entries(state.turnKeys ?? {})
    .filter(([, key]) => {
      const turn = byID.get(key.turnID)
      return (!turn || retained.has(turn.id)) && protectedKey(turn, key.at, now)
    })
    .sort(([, left], [, right]) => left.at - right.at)
  transferOverflowKeys(kept, keys)
  return { turns: kept, turnKeys: Object.fromEntries(keys) }
}

// Both arrays are private to this sweep. Keep legacy entries without a matching
// turn in the index so a 410 cannot silently turn into a new admission.
function transferOverflowKeys(turns: TurnRecord[], keys: [string, TurnKey][]) {
  let index = 0
  while (keys.length > TURN_KEY_LIMIT) {
    const pair = keys[index]
    if (!pair) throw new Error("Cannot safely retain turn keys")
    const [key, entry] = pair
    const position = turns.findIndex(turn => turn.id === entry.turnID && turn.digest === entry.digest)
    const turn = turns[position]
    if (!turn || turn.replayKey) {
      index++
      continue
    }
    turns[position] = { ...turn, replayKey: { fingerprint: keyFingerprint(key), at: entry.at } }
    keys.splice(index, 1)
  }
}

function expireReplayKey(turn: TurnRecord, now: number): TurnRecord {
  if (!turn.replayKey || protectedKey(turn, turn.replayKey.at, now)) return turn
  const { replayKey: _expired, ...rest } = turn
  return rest
}

function pendingGitHubReview(turn: TurnRecord): boolean {
  return Boolean(turn.githubReview && (turn.state === "queued" || turn.state === "running"))
}

export interface PublicTurn {
  id: string
  state: TurnState
  acceptedAt: string
  startedAt?: string
  finishedAt?: string
  sessionID?: string
  runtimeGeneration?: string
  configuration: { settingsVersion: number | null; fingerprint: string | null }
  accounting: { state: "held" | "settled" | "unknown"; nativeExecution?: NativeExecutionSummary }
  cancellation: { requested: boolean; observedStop: boolean; settled: boolean }
  revision?: WorkspaceRevisionStatus
  admissionFailure?: AdmissionFailure
  failureReason?: TurnFailureReason
  nextAction?: "resolve_startup_then_submit_with_new_key" | "choose_available_model_then_submit_with_new_key"
  model?: { requested: string; applied: string | null }
  repositoryInspection?: { expiresAt: string; authorized: number; acknowledged: number }
  recovery: {
    available: boolean
    fromTurnID: string | null
    verifiedAt?: string
    restored: boolean
  }
  /** Present when queued/running work is blocked or stopped by a named quota. */
  blocked?: QuotaBlock
}

function iso(value: number | undefined): string | undefined {
  return value === undefined ? undefined : new Date(value).toISOString()
}

/** Closing a hold is not proof of final usage, including a separate broker charge. */
function usageUnknown(turn: TurnRecord) {
  return turn.repositoryUsageUnknown || quotaStopped(turn) ||
    turn.failureReason === "operator_abandoned" || turn.failureReason === "session_missing"
}

function turnAccounting(turn: TurnRecord, activeReservationID?: string): PublicTurn["accounting"]["state"] {
  const held = Boolean(turn.reservationID && activeReservationID && turn.reservationID === activeReservationID)
  if (held || turn.githubReview?.held) return "held"
  if (usageUnknown(turn)) return "unknown"
  return isTerminalTurn(turn.state) ? "settled" : "unknown"
}

function turnTimestamps(turn: TurnRecord): Pick<PublicTurn, "startedAt" | "finishedAt"> {
  return {
    ...(turn.startedAt !== undefined ? { startedAt: iso(turn.startedAt) } : {}),
    ...(turn.finishedAt !== undefined ? { finishedAt: iso(turn.finishedAt) } : {}),
  }
}

function turnIdentity(turn: TurnRecord): Pick<PublicTurn, "sessionID" | "runtimeGeneration"> {
  return {
    ...(turn.sessionID ? { sessionID: turn.sessionID } : {}),
    ...(turn.runtimeGeneration ? { runtimeGeneration: turn.runtimeGeneration } : {}),
  }
}

function turnRevision(turn: TurnRecord): Pick<PublicTurn, "revision"> {
  if (!turn.revision) return {}
  const { sessionID: _expectedSessionID, ...revision } = turn.revision
  return { revision }
}

function turnCancellation(turn: TurnRecord): PublicTurn["cancellation"] {
  return {
    requested: turn.cancellation?.requested === true,
    observedStop: turn.cancellation?.verified === true && turn.cancellation.observedStop,
    settled: turn.cancellation?.settled === true,
  }
}

function turnRecovery(turn: TurnRecord): PublicTurn["recovery"] {
  return {
    available: turn.recovery?.available === true,
    fromTurnID: turn.recovery?.fromTurnID ?? null,
    ...(turn.recovery?.verifiedAt !== undefined ? { verifiedAt: iso(turn.recovery.verifiedAt) } : {}),
    restored: turn.recovery?.restored === true,
  }
}

function completionProjection(
  turn: TurnRecord,
  completion?: { at: number; outcome: "completed" | "failed" },
): { state: TurnState; finishedAt: number } | undefined {
  if (turn.state === "unknown" && turn.observedOutcome !== undefined) {
    if (turn.finishedAt === undefined) return undefined
    const outcome = turn.observedOutcome
    const state = outcome === "completed" || outcome === "failed" ? outcome : "unknown"
    return { state: hasVerifiedStop(turn) ? "cancelled" : state, finishedAt: turn.finishedAt }
  }
  if (!completion || isTerminalTurn(turn.state)) return undefined
  return { state: completion.outcome, finishedAt: completion.at }
}

function turnConfiguration(turn: TurnRecord): PublicTurn["configuration"] {
  return {
    settingsVersion: turn.configuration?.settingsVersion ?? null,
    fingerprint: turn.configuration?.fingerprint ?? null,
  }
}

function turnModel(turn: TurnRecord): Pick<PublicTurn, "model"> {
  if (!turn.requestedModel) return {}
  return { model: { requested: turn.requestedModel, applied: turn.appliedModel ?? null } }
}

/**
 * Caller-facing projection. Never includes the digest, the R2 key, the queue
 * entry id or any internal accounting identifier.
 */
export function publicTurn(
  turn: TurnRecord,
  options: {
    activeReservationID?: string
    nativeExecution?: NativeExecutionSummary
    now?: number
    /** Durable completion evidence for a turn whose accounting is still held. */
    completion?: { at: number; outcome: "completed" | "failed" }
  } = {},
): PublicTurn {
  const projected = completionProjection(turn, options.completion)
  const nativeExecution = options.nativeExecution ?? (turn.nativeExecutionExcluded ? summarizeNativeExecution({ state: "not_started" }) : undefined)
  return {
    id: turn.id,
    state: projected ? projected.state : turn.state,
    acceptedAt: new Date(turn.acceptedAt).toISOString(),
    ...turnTimestamps(turn),
    ...(projected ? { finishedAt: iso(projected.finishedAt) } : {}),
    ...turnIdentity(turn),
    ...turnRevision(turn),
    ...turnAdmission(turn),
    ...executionFailure(turn),
    ...turnModel(turn),
    ...inspectionReceipt(turn.repositoryInspection),
    configuration: turnConfiguration(turn),
    accounting: { state: turnAccounting(turn, options.activeReservationID), ...(nativeExecution && { nativeExecution }) },
    cancellation: turnCancellation(turn),
    recovery: turnRecovery(turn),
    ...(turn.blocked ? { blocked: turn.blocked } : {}),
  }
}

function executionFailure(turn: TurnRecord): Pick<PublicTurn, "failureReason"> {
  if (turn.state !== "failed" || turn.admissionFailure || hasVerifiedStop(turn)) return {}
  const { failureReason } = turn
  if (failureReason === "execution_failed" || failureReason === "turn_timed_out" ||
    failureReason === "operator_abandoned" || failureReason === "session_missing") return { failureReason }
  return quotaStopped(turn) ? { failureReason: "quota_stopped" } : {}
}

function confirmedEmptyFailure(turn: TurnRecord, reply: unknown, reason: TurnFailureReason | undefined) {
  return turn.state === "failed" && (reply === "" || reason === "execution_failed" || reason === "turn_timed_out")
}

/** A missing historical reply is not proof that the turn never produced one. */
export function turnOutput(turn: TurnRecord, reply: unknown) {
  if (reply !== undefined && typeof reply !== "string") return { available: false, replay: "expired" as const }
  if (reply) return { available: true, replay: "retained" as const }
  const reason = executionFailure(turn).failureReason
  if (quotaStopped(turn) || reason === "session_missing" || (turn.state === "unknown" && turn.finishedAt !== undefined)) {
    return { available: false, replay: "expired" as const }
  }
  return { available: false, replay: turn.startedAt && !confirmedEmptyFailure(turn, reply, reason) ? "expired" as const : "none" as const }
}

function inspectionReceipt(grant: RepositoryInspectionGrant | undefined): Pick<PublicTurn, "repositoryInspection"> {
  if (!grant) return {}
  return { repositoryInspection: {
    expiresAt: new Date(grant.expiresAt).toISOString(), authorized: grant.uses.length,
    acknowledged: grant.uses.filter(use => use.acknowledgedAt !== undefined).length,
  } }
}

function turnAdmission(turn: TurnRecord): Pick<PublicTurn, "admissionFailure" | "nextAction"> {
  if (!turn.admissionFailure) return {}
  return { admissionFailure: turn.admissionFailure, nextAction: turn.admissionFailure === "model_unavailable"
    ? "choose_available_model_then_submit_with_new_key" : "resolve_startup_then_submit_with_new_key" }
}

/**
 * Resolve a key that already takes up a waiting queue entry. The entry either
 * names a turn (replay or conflict) or predates turn records (same receipt).
 */
export type WaitingKeyOutcome =
  | { kind: "enqueued"; id: string; position: number; depth: number; limit: number; duplicate: true }
  | { kind: "replayed"; turn: TurnRecord }
  | { kind: "conflict"; turnID: string }

export function waitingKey(
  state: Pick<ConversationState, "queue" | "turns">,
  key: string,
  limit: number,
  digest?: string,
): WaitingKeyOutcome | undefined {
  const queue = state.queue ?? []
  const position = queue.findIndex((queued) => queued.idempotencyKey === key)
  const existing = position < 0 ? undefined : queue[position]
  if (!existing) return undefined
  const turn = existing.turnID
    ? (state.turns ?? []).find((candidate) => candidate.id === existing.turnID)
    : undefined
  if (!turn) {
    return { kind: "enqueued", id: existing.id, position: position + 1, depth: queue.length, limit, duplicate: true }
  }
  // A waiting entry must not mask reused-key content drift.
  if (digest !== undefined && digest !== turn.digest) return { kind: "conflict", turnID: turn.id }
  return { kind: "replayed", turn }
}

/**
 * Decide one `beginTurn` write: an existing key replays or conflicts, otherwise
 * the turn joins the retained set under the same serialized write.
 */
export function admitTurn(
  state: ConversationState,
  turn: TurnRecord,
  options: { key?: string; active?: boolean; now?: number } = {},
): { result: TurnBeginResult; next?: ConversationState } {
  const now = options.now ?? Date.now()
  const replay = options.key ? existingTurnKey(state, options.key, turn.digest, now) : undefined
  if (replay) return { result: replay }
  const retained = retainTurns(state, now)
  const swept = retainTurns({
    ...state,
    turns: [...retained.turns, turn],
    turnKeys: withTurnKey(retained.turnKeys, options.key, turn, turn.acceptedAt),
  }, now)
  return {
    result: { kind: "created", turn },
    next: { ...state, ...swept, ...(options.active ? { turnID: turn.id } : {}) },
  }
}

/** Turn states a conversation may hold before its first dispatch has started. */
const UNSENT_TURN_STATES: readonly TurnState[] = ["accepted", "queued"]

function isUnstartedTurn(turn: TurnRecord): boolean {
  return turn.startedAt === undefined && turn.finishedAt === undefined &&
    turn.sessionID === undefined && turn.reservationID === undefined &&
    turn.cancellation === undefined && turn.recovery === undefined &&
    turn.configuration === undefined && UNSENT_TURN_STATES.includes(turn.state)
}

/**
 * An admitting message records its turn before the container image is chosen,
 * so a conversation is still fresh when that one unstarted turn and its key are
 * all the turn state it holds. Anything else is history.
 */
export function isFreshTurnState(
  state: Pick<ConversationState, "turnID" | "turns" | "turnKeys">,
): boolean {
  const turns = state.turns
  if (turns === undefined) return state.turnID === undefined && state.turnKeys === undefined
  if (!Array.isArray(turns) || turns.length !== 1 || turns[0]?.id !== state.turnID) return false
  const turn = turns[0]
  if (!turn || !isUnstartedTurn(turn)) return false
  return Object.values(state.turnKeys ?? {}).every((key) => key.turnID === turn.id)
}

// Look before pruning. A turn reaching its history limit during this request
// still owns its key until the associated receipt expires.
export function existingTurnKey(state: ConversationState, key: string, digest: string, now = Date.now()):
  Exclude<TurnBeginResult, { kind: "created" }> | undefined {
  const keys = state.turnKeys ?? {}
  const existing = Object.hasOwn(keys, key) ? keys[key] : undefined
  if (existing) {
    const found = turnByID(state, existing.turnID)
    if (!protectedKey(found, existing.at, now)) return undefined
    if (existing.digest !== digest) return { kind: "conflict", turnID: existing.turnID }
    return found ? { kind: "replayed", turn: found } : { kind: "expired" }
  }
  return displacedKey(state, key, digest, now)
}

function displacedKey(state: ConversationState, key: string, digest: string, now: number):
  Exclude<TurnBeginResult, { kind: "created" }> | undefined {
  const fingerprint = keyFingerprint(key)
  const found = state.turns?.find(turn => turn.replayKey?.fingerprint === fingerprint)
  if (!found?.replayKey || !protectedKey(found, found.replayKey.at, now)) return undefined
  return found.digest === digest ? { kind: "replayed", turn: found } : { kind: "conflict", turnID: found.id }
}

function withTurnKey(
  turnKeys: Record<string, TurnKey>,
  key: string | undefined,
  turn: TurnRecord,
  now: number,
): Record<string, TurnKey> {
  if (!key) return turnKeys
  return { ...turnKeys, [key]: { turnID: turn.id, digest: turn.digest, at: now } }
}

/** Drop a turn whose work never started, and release its key for a retry. */
export function abandonedTurn(
  state: ConversationState,
  id: string,
  key?: string,
): ConversationState | undefined {
  const turns = state.turns ?? []
  if (!turns.some((turn) => turn.id === id)) return undefined
  const turnKeys = { ...(state.turnKeys ?? {}) }
  if (key && turnKeys[key]?.turnID === id) delete turnKeys[key]
  return {
    ...state,
    turns: turns.filter((turn) => turn.id !== id),
    turnKeys,
    ...(state.turnID === id ? { turnID: undefined } : {}),
  }
}

/** Move one turn forward; a terminal state releases the active pointer. */
export function transitionedTurn(
  state: ConversationState,
  id: string,
  patch: Partial<Omit<TurnRecord, "id" | "acceptedAt" | "digest" | "delivery">>,
): { next: ConversationState; turn: TurnRecord } | undefined {
  const turns = state.turns ?? []
  const index = turns.findIndex((turn) => turn.id === id)
  const current = turns[index]
  if (!current) return undefined
  const turn: TurnRecord = { ...current, ...patch, id: current.id }
  const next = [...turns]
  next[index] = turn
  const released = isTerminalTurn(turn.state) && state.turnID === id
  return { next: { ...state, turns: next, ...(released ? { turnID: undefined } : {}) }, turn }
}

export function turnByID(state: ConversationState, id: string): TurnRecord | undefined {
  return state.turns?.find((turn) => turn.id === id)
}

export function claimedQueuedRevision(state: ConversationState, queueID: string) {
  const head = state.queue?.[0]
  if (state.phase !== "admitting" || head?.id !== queueID || !head.turnID) return undefined
  const turn = turnByID(state, head.turnID)
  if (turn?.state !== "queued" || !turn.revision) return undefined
  return { turn, revision: turn.revision }
}

export function blockedQueuedRevision(state: ConversationState, queueID: string, code: WorkspaceRevisionBlock): ConversationState | undefined {
  const claimed = claimedQueuedRevision(state, queueID)
  if (!claimed) return undefined
  const queue = (state.queue ?? []).slice(1)
  const phase = queue.length ? "queued" : "idle"
  if (!canTransition(state.phase ?? "idle", phase)) return undefined
  return transitionedTurn({ ...state, queue, phase }, claimed.turn.id, {
    state: "failed", finishedAt: Date.now(), revision: { ...claimed.revision, blocked: code },
  })?.next
}

/** A claimed delegation can be withdrawn only before its dispatch marker. */
function withdrawClaim(state: ConversationState, queueID: string): ConversationState | undefined {
  const hold = state.budgetReservation
  if (state.admissionID || state.turnID) return undefined
  if (hold && (hold.dispatched !== false || hold.cancelled || hold.queueID !== queueID)) return undefined
  const next = withoutQueueEntry(state, 0)
  const phase = next.queue?.length ? "queued" : "idle"
  // Fence both the delayed dispatch and reuse of its hold by another turn.
  return hold ? { ...next, phase, budgetReservation: { ...hold, cancelled: true } } : { ...next, phase }
}

export function waitingTarget(state: ConversationState, id: string) {
  const turn = turnByID(state, id)
  if (turn?.state !== "queued" || !turn.queueID) return
  const index = (state.queue ?? []).findIndex(entry => entry.id === turn.queueID && entry.turnID === id)
  if (index < 0) return
  const claimed = index === 0 && state.phase === "admitting"
  const without = claimed ? withdrawClaim(state, turn.queueID) : withoutQueueEntry(state, index)
  return { turn, index, claimed, without }
}

export function cancelWaitingTurns(state: Pick<ConversationState, "queue" | "turns">): Pick<ConversationState, "turns"> {
  if (!state.turns) return {}
  const entries = new Set(state.queue?.map((entry) => entry.turnID))
  const cancelledAt = Date.now()
  return { turns: state.turns.map((turn) => turn.state === "queued" && entries.has(turn.id)
    ? { ...turn, state: "cancelled", finishedAt: cancelledAt, cancellation: { requested: true, observedStop: false, settled: true } }
    : turn) }
}

/** A prior execution in a reused session cannot confirm this turn's stop. */
export function hasInterruptionEvidence(state: ConversationState, turn: TurnRecord): boolean {
  const execution = state.usageExecution
  return execution?.terminalOutcome === "interrupted" && execution.sessionID === state.sessionID &&
    execution.sessionID === turn.sessionID && turn.executionBaseline !== undefined &&
    execution.startedSeq > turn.executionBaseline && execution.terminalSeq > execution.startedSeq
}

/**
 * The turn a dispatched reservation starts: the head entry's turn while a
 * queue dispatch is in flight, otherwise the active turn.
 */
function dispatchedTurn(
  state: Pick<ConversationState, "queue" | "turns" | "turnID" | "sessionID" | "usageCursor">,
  input: { reservationID: string; dispatchedAt: number; queueID?: string; appliedModel?: string },
): Pick<ConversationState, "turnID" | "turns"> {
  const turnID = input.queueID !== undefined ? state.queue?.[0]?.turnID : state.turnID
  if (!turnID) return { turnID: undefined }
  const cursor = state.usageCursor
  const executionBaseline = cursor?.sessionID === state.sessionID ? cursor?.seq : 0
  return {
    turnID,
    turns: (state.turns ?? []).map((turn) => turn.id === turnID
      ? {
        ...turn,
        state: "dispatched" as const,
        startedAt: turn.startedAt ?? input.dispatchedAt,
        reservationID: input.reservationID,
        executionBaseline,
        ...(input.appliedModel ? { appliedModel: input.appliedModel } : {}),
        ...(state.sessionID ? { sessionID: state.sessionID } : {}),
      }
      : turn),
  }
}

export interface DispatchTurnOptions { queueID?: string; turn?: TurnRecord; appliedModel?: string }

/** Atomically bind the retained turn, FIFO head and reservation to the dispatch. */
export function dispatchConversationTurn(
  state: ConversationState,
  reservation: BudgetReservation,
  turnBaseline: string | undefined,
  { queueID, turn, appliedModel }: DispatchTurnOptions,
): ConversationState {
  const dispatchedAt = Date.now()
  const tracked = turn ? admitTurn(state, turn, { active: true }).next ?? state : state
  return {
    ...tracked,
    phase: "admitting",
    // The previous dispatch's closure must not suppress this dispatch's observation.
    closedTurn: undefined,
    admissionID: undefined,
    admissionStartedAt: undefined,
    budgetReservation: { ...reservation, dispatched: true },
    runStartedAt: dispatchedAt,
    turnBaseline,
    ...dispatchedTurn(tracked, { reservationID: reservation.reservationID, dispatchedAt, queueID, appliedModel }),
    ...(queueID !== undefined ? { queue: (state.queue ?? []).slice(1) } : {}),
  }
}

/** Remove the queue entry already matched in the same state snapshot. */
export function withoutQueueEntry(state: ConversationState, index: number): ConversationState {
  const queue = state.queue ?? []
  const next = [...queue.slice(0, index), ...queue.slice(index + 1)]
  return {
    ...state,
    queue: next,
    ...(next.length === 0 && state.phase === "queued" ? { phase: "idle" as const } : {}),
  }
}
