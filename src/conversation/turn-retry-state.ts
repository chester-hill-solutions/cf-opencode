import type { ConversationState } from "../conversation-state"
import { toMillis } from "../messages"
import { isTerminalTurn, turnByID } from "../turns"
import { TURN_RETRY_LIMIT, turnRetryDelay } from "./failure-policy"

export type TurnRetryClaim =
  | { ok: true; sessionID: string; reservationID: string; reservationDate?: string }
  | { ok: false; reason: "stopped" | "superseded" | "changed" }

export interface RetryStateStorage {
  update<T>(task: (state: ConversationState) => { next?: ConversationState; result: T; prune?: boolean }): Promise<T>
}

export interface BeginTurnRetryDeliveryInput {
  turnID: string
  sessionID: string
  attempts: number
  afterMessageID: string
  reservationID: string
  reservationDate?: string
  runStartedAt?: number
  token: string
  at: number
}

export interface AcceptedSteeringInput {
  turnID: string
  sessionID: string
  at: number
  messageID?: string
}

export interface ScheduleTurnRetryInput {
  turnID: string
  sessionID: string
  failureID: string
  failureAt?: number
  reason: string
  now: number
  /** Observed message ids in runtime order, when available. */
  messageIDs?: readonly string[]
}

export type ScheduleTurnRetryResult =
  | { kind: "scheduled"; attempts: number; nextAttemptAt: number; sessionID: string; reservationID?: string; reservationDate?: string }
  | { kind: "superseded"; attempts: number }
  | { kind: "exhausted"; attempts: number }
  | { kind: "stopped" | "changed" | "delivery_pending" }

function changedTurn(state: ConversationState, input: BeginTurnRetryDeliveryInput): boolean {
  const hold = state.budgetReservation
  return state.phase !== "running" || state.turnID !== input.turnID || state.sessionID !== input.sessionID ||
    hold?.dispatched !== true || hold.reservationID !== input.reservationID ||
    hold.date !== input.reservationDate || state.runStartedAt !== input.runStartedAt
}

function unavailableTurn(state: ConversationState, input: BeginTurnRetryDeliveryInput): boolean {
  const turn = turnByID(state, input.turnID)
  return !turn || isTerminalTurn(turn.state) || turn.cancellation?.requested === true
}

function pendingRetry(state: ConversationState, input: BeginTurnRetryDeliveryInput) {
  const retry = state.turnRetry
  if (!retry || retry.turnID !== input.turnID || retry.attempts !== input.attempts ||
    retry.afterMessageID !== input.afterMessageID || retry.promptedAt !== undefined || retry.delivery !== undefined) return undefined
  return retry
}

const STEERING_FAILURE_SKEW_MS = 500

function normalizedTime(value: number | undefined): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return undefined
  return toMillis(value)
}

function orderedAfterSteering(
  steering: NonNullable<ConversationState["turnSteering"]>, input: ScheduleTurnRetryInput,
): boolean | undefined {
  if (!steering.messageID || !input.messageIDs) return undefined
  const failureIndex = input.messageIDs.indexOf(input.failureID)
  const steeringIndex = input.messageIDs.indexOf(steering.messageID)
  if (failureIndex < 0 || steeringIndex < 0) return undefined
  return failureIndex > steeringIndex
}

function steeringTimestampFence(
  steering: NonNullable<ConversationState["turnSteering"]>, input: ScheduleTurnRetryInput,
): boolean {
  const failureAt = normalizedTime(input.failureAt)
  // An absent or invalid timestamp cannot prove post-steer ordering: fence it
  // conservatively so it can never produce a duplicate prompt.
  if (failureAt === undefined) return true
  const now = normalizedTime(input.now) ?? input.now
  // Clamp future-dated timestamps to controller observation time and treat a
  // bounded skew window around acceptance as pre-steer/ambiguous.
  const acceptedAt = normalizedTime(steering.acceptedAt) ?? steering.acceptedAt
  const boundedFailureAt = failureAt > now ? now : failureAt
  return boundedFailureAt <= acceptedAt + STEERING_FAILURE_SKEW_MS
}

function steeringAcceptedAt(state: ConversationState, input: ScheduleTurnRetryInput): number | undefined {
  const steering = state.turnSteering
  if (!steering || steering.turnID !== input.turnID || steering.sessionID !== state.sessionID) return undefined
  const acceptedAt = normalizedTime(steering.acceptedAt) ?? steering.acceptedAt
  const ordered = orderedAfterSteering(steering, input)
  if (ordered !== undefined) return ordered ? undefined : acceptedAt
  return steeringTimestampFence(steering, input) ? acceptedAt : undefined
}

/** Atomically recheck turn ownership/cancellation and fence the retry prompt before sending. */
export function beginTurnRetryDelivery(store: RetryStateStorage, input: BeginTurnRetryDeliveryInput): Promise<TurnRetryClaim> {
  return store.update<TurnRetryClaim>((state) => {
    if (changedTurn(state, input)) return { result: { ok: false, reason: "changed" } }
    if (unavailableTurn(state, input)) return { result: { ok: false, reason: "stopped" } }
    if (state.turnRetry?.supersededAt !== undefined) return { result: { ok: false, reason: "superseded" } }
    const retry = pendingRetry(state, input)
    if (!retry) return { result: { ok: false, reason: "changed" } }
    return {
      next: { ...state, turnRetry: { ...retry, delivery: { token: input.token, at: input.at, state: "dispatching" } } },
      result: {
        ok: true, sessionID: input.sessionID, reservationID: input.reservationID,
        ...(input.reservationDate === undefined ? {} : { reservationDate: input.reservationDate }),
      },
    }
  })
}

/** Record confirmed prompt delivery only for the fence this attempt wrote. */
export function completeTurnRetryDelivery(store: RetryStateStorage, token: string, at: number): Promise<boolean> {
  return store.update((state) => {
    const retry = state.turnRetry
    if (retry?.delivery?.token !== token || retry.delivery.state !== "dispatching") return { result: false }
    const { delivery: _delivery, ...rest } = retry
    return { next: { ...state, turnRetry: { ...rest, promptedAt: at } }, result: true }
  })
}

/** Mark a dispatched resume prompt ambiguous; it is never blindly resent. */
export function markTurnRetryDeliveryUnknown(store: RetryStateStorage, token: string, at: number): Promise<boolean> {
  return store.update((state) => {
    const retry = state.turnRetry
    if (!retry?.delivery || retry.delivery.token !== token || retry.delivery.state === "unknown") return { result: false }
    return {
      next: { ...state, turnRetry: { ...retry, delivery: { ...retry.delivery, state: "unknown", unknownAt: at } } },
      result: true,
    }
  })
}

/** Persist accepted steering for its turn/session and supersede any pending retry. */
export function recordAcceptedSteering(
  store: RetryStateStorage, input: AcceptedSteeringInput,
): Promise<{ recorded: boolean; superseded: boolean }> {
  if (!input.turnID || !input.sessionID) return Promise.resolve({ recorded: false, superseded: false })
  return store.update<{ recorded: boolean; superseded: boolean }>((state) => {
    if (state.turnID !== input.turnID || state.sessionID !== input.sessionID) {
      return { result: { recorded: false, superseded: false } }
    }
    const retry = state.turnRetry
    const superseded = retry !== undefined && retry.turnID === input.turnID &&
      retry.promptedAt === undefined && retry.delivery === undefined && retry.supersededAt === undefined
    const nextRetry = superseded ? { ...retry, supersededAt: input.at } : retry
    return {
      next: {
        ...state,
        turnSteering: {
          turnID: input.turnID, sessionID: input.sessionID, acceptedAt: input.at,
          ...(input.messageID ? { messageID: input.messageID } : {}),
        },
        ...(nextRetry ? { turnRetry: nextRetry } : {}),
      },
      result: { recorded: true, superseded },
    }
  })
}

function stateMismatch(state: ConversationState, input: ScheduleTurnRetryInput): boolean {
  return state.phase !== "running" || state.turnID !== input.turnID || state.sessionID !== input.sessionID ||
    state.budgetReservation?.dispatched !== true
}

function turnStopped(turn: ReturnType<typeof turnByID>): boolean {
  return !turn || isTerminalTurn(turn.state) || turn.cancellation?.requested === true
}

function deliveryPending(retry: ConversationState["turnRetry"]): boolean {
  return retry?.delivery?.state === "dispatching" || retry?.delivery?.state === "unknown"
}

function activeRetry(state: ConversationState, turnID: string) {
  return state.turnRetry?.turnID === turnID ? state.turnRetry : undefined
}

function supersededTransition(
  state: ConversationState, input: ScheduleTurnRetryInput,
  context: { retry: ConversationState["turnRetry"]; attempts: number; acceptedAt: number },
): { next?: ConversationState; result: ScheduleTurnRetryResult } {
  const { retry, attempts, acceptedAt } = context
  if (retry?.afterMessageID === input.failureID && retry.supersededAt !== undefined) {
    return { result: { kind: "superseded", attempts } }
  }
  const fence = {
    turnID: input.turnID, attempts, afterMessageID: input.failureID,
    nextAttemptAt: acceptedAt, supersededAt: acceptedAt, reason: input.reason,
  }
  return { next: { ...state, turnRetry: fence }, result: { kind: "superseded", attempts } }
}

function retryTransition(
  state: ConversationState, input: ScheduleTurnRetryInput, attempts: number,
): { next?: ConversationState; result: ScheduleTurnRetryResult } {
  if (attempts >= TURN_RETRY_LIMIT) return { result: { kind: "exhausted", attempts } }
  const nextAttemptAt = input.now + turnRetryDelay(attempts + 1)
  const hold = state.budgetReservation
  return {
    next: {
      ...state,
      turnRetry: {
        turnID: input.turnID, attempts: attempts + 1, afterMessageID: input.failureID,
        nextAttemptAt, reason: input.reason,
      },
    },
    result: {
      kind: "scheduled", attempts: attempts + 1, nextAttemptAt, sessionID: input.sessionID,
      ...(hold?.reservationID ? { reservationID: hold.reservationID } : {}),
      ...(hold?.date ? { reservationDate: hold.date } : {}),
    },
  }
}

function scheduleTransition(
  state: ConversationState, input: ScheduleTurnRetryInput,
): { next?: ConversationState; result: ScheduleTurnRetryResult } {
  if (stateMismatch(state, input)) return { result: { kind: "changed" } }
  if (turnStopped(turnByID(state, input.turnID))) return { result: { kind: "stopped" } }
  const retry = activeRetry(state, input.turnID)
  if (deliveryPending(retry)) return { result: { kind: "delivery_pending" } }
  const attempts = retry?.attempts ?? 0
  const acceptedAt = steeringAcceptedAt(state, input)
  return acceptedAt !== undefined
    ? supersededTransition(state, input, { retry, attempts, acceptedAt })
    : retryTransition(state, input, attempts)
}

/** Schedule an automatic retry under the steering lock, or fence a pre-steer failure. */
export function scheduleTurnRetry(store: RetryStateStorage, input: ScheduleTurnRetryInput): Promise<ScheduleTurnRetryResult> {
  return store.update<ScheduleTurnRetryResult>((state) => scheduleTransition(state, input))
}

export interface CallerContinuationInput {
  turnID: string
  key: string
  now: number
}

export type CallerContinuationResult =
  | { kind: "scheduled" | "replayed"; attempt: number; nextAttemptAt: number }
  | { kind: "exists" | "unavailable" | "hold_settled" | "delivery_pending" | "stopped" | "foreign" }

/**
 * Re-arm one exhausted automatic retry at the caller's request. It never creates
 * a reservation, clears a delivery fence or supersedes steering: only a held,
 * un-fenced, current turn with an exhausted retry can continue.
 */
export function scheduleCallerContinuation(
  store: RetryStateStorage,
  input: CallerContinuationInput,
): Promise<CallerContinuationResult> {
  return store.update<CallerContinuationResult>((state) => continuationTransition(state, input))
}

function existingContinuation(
  state: ConversationState,
  input: CallerContinuationInput,
): CallerContinuationResult | undefined {
  const prior = state.turnContinuation?.turnID === input.turnID ? state.turnContinuation : undefined
  if (!prior) return undefined
  return prior.key === input.key
    ? { kind: "replayed", attempt: prior.attempt, nextAttemptAt: prior.nextAttemptAt }
    : { kind: "exists" }
}

function continuationRefusal(
  state: ConversationState,
  retry: NonNullable<ConversationState["turnRetry"]>,
): CallerContinuationResult | undefined {
  if (deliveryPending(retry)) return { kind: "delivery_pending" }
  if (!state.budgetReservation) return { kind: "hold_settled" }
  if (turnStopped(turnByID(state, retry.turnID))) return { kind: "stopped" }
  if (retry.attempts < TURN_RETRY_LIMIT || retry.supersededAt !== undefined) return { kind: "unavailable" }
  return undefined
}

function continuationTransition(
  state: ConversationState,
  input: CallerContinuationInput,
): { next?: ConversationState; result: CallerContinuationResult } {
  if (state.turnID !== input.turnID) return { result: { kind: "foreign" } }
  const retry = activeRetry(state, input.turnID)
  if (!retry) return { result: { kind: "unavailable" } }
  const existing = existingContinuation(state, input)
  if (existing) return { result: existing }
  const refusal = continuationRefusal(state, retry)
  if (refusal) return { result: refusal }
  const continuation = { turnID: input.turnID, key: input.key, attempt: retry.attempts, at: input.now, nextAttemptAt: input.now }
  // The exhausted record still names the previous failure and its sent prompt.
  // Rebind to the terminal assistant message and open a fresh delivery fence.
  const completion = state.turnCompletion?.turnID === input.turnID ? state.turnCompletion : undefined
  const afterMessageID = completion?.assistantMessageID ?? retry.afterMessageID
  return {
    next: {
      ...state,
      turnRetry: {
        ...retry, afterMessageID, nextAttemptAt: input.now,
        promptedAt: undefined, promptFailures: undefined, delivery: undefined,
      },
      turnContinuation: continuation,
    },
    result: { kind: "scheduled", attempt: continuation.attempt, nextAttemptAt: continuation.nextAttemptAt },
  }
}

function openTurnForPromptFailure(state: ConversationState, input: { turnID: string }) {
  if (state.phase !== "running" || state.turnID !== input.turnID) return undefined
  const turn = turnByID(state, input.turnID)
  return turn && !isTerminalTurn(turn.state) && turn.cancellation?.requested !== true ? turn : undefined
}

function retryForPromptFailure(state: ConversationState, input: {
  turnID: string
  attempts: number
  afterMessageID: string
}) {
  const retry = state.turnRetry
  if (!retry || retry.turnID !== input.turnID || retry.attempts !== input.attempts ||
    retry.afterMessageID !== input.afterMessageID) return undefined
  if (retry.promptedAt !== undefined || retry.supersededAt !== undefined || retry.delivery !== undefined) return undefined
  return retry
}

/** Back off a resume prompt that could not be prepared before any delivery fence existed. */
export function recordTurnRetryPromptFailure(store: RetryStateStorage, input: {
  turnID: string
  attempts: number
  afterMessageID: string
  nextAttemptAt: number
}): Promise<number | undefined> {
  return store.update((state) => {
    const turn = openTurnForPromptFailure(state, input)
    const retry = turn ? retryForPromptFailure(state, input) : undefined
    if (!turn || !retry) return { result: undefined }
    const promptFailures = (retry.promptFailures ?? 0) + 1
    return {
      next: { ...state, turnRetry: { ...retry, promptFailures, nextAttemptAt: input.nextAttemptAt } },
      result: promptFailures,
    }
  })
}
