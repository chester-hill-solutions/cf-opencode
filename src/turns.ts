import { backend } from "./blood/backend"
import type { BudgetReservation, ConversationState, SlackTarget } from "./conversation-state"
import type { WorkspaceRevisionBlock, WorkspaceRevisionStatus, WorkspaceRevisionTurn } from "./workspace-revision"
import type { RepositoryInspectionGrant } from "./repository-inspection"
import type { NativeCheckGrantRequest, SlackAccessRequester } from "./conversation/requests"
import type { NativeExecutionSummary } from "./native-execution"
import type { WorkOrder } from "./work-order"

/**
 * Turn records are the caller-facing identity of one accepted request
 * (R1-4a D1). They are bounded and pruned; they carry no prompt text, no
 * credential and no output, so status can be served without reading the
 * workspace. All retention, admission and projection decisions run in
 * blood/backend/turns.blood; TypeScript supplies the clock and UUIDs and
 * performs the async SHA-256 digest.
 */

/** Caller-facing lifecycle of one accepted request (R1-4a D1). */
export type TurnState =
  | "queued"
  | "accepted"
  | "dispatched"
  | "running"
  | "completed"
  | "failed"
  | "cancelled"
  | "unknown"

export type AdmissionFailure = "session_start_retry_limit" | "queue_entry_lost" | "model_unavailable"

export interface TurnConfiguration {
  settingsVersion?: number
  /** Settings version + image digest + applied flags, captured at dispatch. */
  fingerprint?: string
}

export interface TurnRecord {
  id: string
  state: TurnState
  acceptedAt: number
  startedAt?: number
  finishedAt?: number
  sessionID?: string
  runtimeGeneration?: string
  /** Queue entry that will become this turn, while it waits. */
  queueID?: string
  delivery: "queue" | "steer" | "interrupt"
  /** Content digest binding an idempotency key to one request. */
  digest: string
  /** Structured details live separately for exact-turn reads. */
  hasWorkOrder?: true
  configuration?: TurnConfiguration
  /** Settings hold owned while the turn can still be charged. */
  reservationID?: string
  /** Durable same-session log watermark captured before dispatch. */
  executionBaseline?: number
  /** Latest bounded OpenCode tool-part timestamp observed during this active turn. */
  lastToolActivityAt?: number
  cancellation?: { requested: boolean; observedStop: boolean; settled: boolean; verified?: true; requestedAt?: number; observedAt?: number }
  /** The bot's Slack stop card, retained with this turn until its last update. */
  slackStopNotice?: SlackTarget & { messageTs: string }
  /** Signed Slack actor whose turn may request workspace access. */
  slackAccessRequester?: SlackAccessRequester
  recovery?: { available: boolean; fromTurnID?: string; verifiedAt?: number; restored: boolean }
  revision?: WorkspaceRevisionTurn
  githubReview?: { held: boolean }
  admissionFailure?: AdmissionFailure
  requestedModel?: string
  appliedModel?: string
  repositoryInspection?: RepositoryInspectionGrant
  /** The embedded host admitted this HTTP turn without a native capability. */
  nativeExecutionExcluded?: true
}

/** Idempotency key → turn, bounded by `TURN_KEY_LIMIT` and 24 h. */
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
export const TURN_RETENTION_COUNT = backend.turnRetentionCount() as 50
/** A turn younger than this is retained even when older than the count window. */
export const TURN_RETENTION_MS = backend.turnRetentionMs()
/** An idempotency key replays its turn for this long, then starts a new turn. */
export const TURN_KEY_WINDOW_MS = backend.turnKeyWindowMs()
/** Bounded key map so a burst of distinct keys cannot grow state forever. */
export const TURN_KEY_LIMIT = backend.turnKeyLimit() as 200

export const TERMINAL_TURN_STATES: readonly TurnState[] = backend.terminalTurnStates() as readonly TurnState[]

export function isTerminalTurn(state: TurnState): boolean {
  return backend.isTerminalTurn(state)
}

export function hasVerifiedStop(turn: TurnRecord | undefined): boolean {
  return backend.hasVerifiedStop(turn)
}

/** Content digest: the same key with different work is a conflict, not a replay. */
export async function turnDigest(input: {
  text: string; user?: string; delivery: string; model?: string; nativeCheckGrant?: NativeCheckGrantRequest; workOrder?: WorkOrder
}): Promise<string> {
  const body = backend.turnDigestBody(input)
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(body))
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("").slice(0, 32)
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
  return backend.newTurn<TurnRecord>({
    ...input,
    id: crypto.randomUUID(),
    now: Date.now(),
  })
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
  return backend.retainTurns<{ turns: TurnRecord[]; turnKeys: Record<string, TurnKey> }>({ state, now })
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
  nextAction?: "resolve_startup_then_submit_with_new_key" | "choose_available_model_then_submit_with_new_key"
  model?: { requested: string; applied: string | null }
  repositoryInspection?: { expiresAt: string; authorized: number; acknowledged: number }
  recovery: {
    available: boolean
    fromTurnID: string | null
    verifiedAt?: string
    restored: boolean
  }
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
  return backend.publicTurn<PublicTurn>({ turn, options })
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
  const result = backend.waitingKey<WaitingKeyOutcome>({
    state,
    key,
    limit,
    ...(digest === undefined ? {} : { digest }),
  })
  return result ?? undefined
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
  return backend.admitTurn<{ result: TurnBeginResult; next?: ConversationState }>({
    state,
    turn,
    ...options,
    now: options.now ?? Date.now(),
  })
}

/**
 * An admitting message records its turn before the container image is chosen,
 * so a conversation is still fresh when that one unstarted turn and its key are
 * all the turn state it holds. Anything else is history.
 */
export function isFreshTurnState(
  state: Pick<ConversationState, "turnID" | "turns" | "turnKeys">,
): boolean {
  return backend.isFreshTurnState(state)
}

export function existingTurnKey(
  state: ConversationState,
  key: string,
  digest: string,
): Exclude<TurnBeginResult, { kind: "created" }> | undefined {
  return backend.existingTurnKey<Exclude<TurnBeginResult, { kind: "created" }>>({
    state,
    key,
    digest,
    now: Date.now(),
  }) ?? undefined
}

/** Project older retry-limit receipts from committed state without touching in-flight writes. */
export function reconcileLostQueueTurn(state: ConversationState, turn: TurnRecord): TurnRecord {
  return backend.reconcileLostQueueTurn<TurnRecord>({ state, turn })
}

/** Drop a turn whose work never started, and release its key for a retry. */
export function abandonedTurn(
  state: ConversationState,
  id: string,
  key?: string,
): ConversationState | undefined {
  return backend.abandonedTurn<ConversationState>({
    state,
    id,
    ...(key === undefined ? {} : { key }),
  }) ?? undefined
}

/** Move one turn forward; a terminal state releases the active pointer. */
export function transitionedTurn(
  state: ConversationState,
  id: string,
  patch: Partial<Omit<TurnRecord, "id" | "acceptedAt" | "digest" | "delivery">>,
): { next: ConversationState; turn: TurnRecord } | undefined {
  return backend.transitionedTurn<{ next: ConversationState; turn: TurnRecord }>(
    state, id, patch as Record<string, unknown>) ?? undefined
}

export function turnByID(state: ConversationState, id: string): TurnRecord | undefined {
  return backend.turnById<TurnRecord>({ state, id }) ?? undefined
}

export function claimedQueuedRevision(
  state: ConversationState,
  queueID: string,
): { turn: TurnRecord; revision: WorkspaceRevisionTurn } | undefined {
  return backend.claimedQueuedRevision<{ turn: TurnRecord; revision: WorkspaceRevisionTurn }>({ state, queueID }) ?? undefined
}

export function blockedQueuedRevision(
  state: ConversationState,
  queueID: string,
  code: WorkspaceRevisionBlock,
): ConversationState | undefined {
  return backend.blockedQueuedRevision<ConversationState>({ state, queueID, code, now: Date.now() }) ?? undefined
}

export function cancelWaitingTurns(
  state: Pick<ConversationState, "queue" | "turns">,
): Pick<ConversationState, "turns"> {
  return backend.cancelWaitingTurns<Pick<ConversationState, "turns">>({ state, now: Date.now() })
}

/** A prior execution in a reused session cannot confirm this turn's stop. */
export function hasInterruptionEvidence(state: ConversationState, turn: TurnRecord): boolean {
  return backend.hasInterruptionEvidence({ state, turn })
}

export interface DispatchTurnOptions { queueID?: string; turn?: TurnRecord; appliedModel?: string }

/** Atomically bind the retained turn, FIFO head and reservation to the dispatch. */
export function dispatchConversationTurn(
  state: ConversationState,
  reservation: BudgetReservation,
  turnBaseline: string | undefined,
  { queueID, turn, appliedModel }: DispatchTurnOptions,
): ConversationState {
  return backend.dispatchConversationTurn<ConversationState>({
    state,
    reservation,
    turnBaseline,
    queueID,
    turn,
    appliedModel,
    now: Date.now(),
  })
}

/** Remove the queue entry already matched in the same state snapshot. */
export function withoutQueueEntry(state: ConversationState, index: number): ConversationState {
  return backend.withoutQueueEntry<ConversationState>({ state, index })
}
