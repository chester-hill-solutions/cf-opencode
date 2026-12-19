import type { ConversationState } from "../conversation-state"
import { isTerminalTurn, turnByID } from "../turns"

export type TurnRetryClaim = { ok: true } | { ok: false; reason: "stopped" | "superseded" | "changed" }

export interface RetryStateStorage {
  update<T>(task: (state: ConversationState) => { next?: ConversationState; result: T; prune?: boolean }): Promise<T>
}

export interface BeginTurnRetryDeliveryInput {
  turnID: string
  sessionID: string
  attempts: number
  afterMessageID: string
  token: string
  at: number
}

function changedTurn(state: ConversationState, input: BeginTurnRetryDeliveryInput): boolean {
  return state.phase !== "running" || state.turnID !== input.turnID || state.sessionID !== input.sessionID ||
    state.budgetReservation?.dispatched !== true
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
      result: { ok: true },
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

/** Accepted steering supersedes an unprompted automatic continuation for the same turn. */
export function supersedeTurnRetry(store: RetryStateStorage, turnID: string, at: number): Promise<boolean> {
  if (!turnID) return Promise.resolve(false)
  return store.update((state) => {
    const retry = state.turnRetry
    if (!retry || retry.turnID !== turnID || state.turnID !== turnID) return { result: false }
    if (retry.promptedAt !== undefined || retry.delivery !== undefined || retry.supersededAt !== undefined) {
      return { result: false }
    }
    return { next: { ...state, turnRetry: { ...retry, supersededAt: at } }, result: true }
  })
}

/** Back off a resume prompt that could not be prepared before any delivery fence existed. */
export function recordTurnRetryPromptFailure(store: RetryStateStorage, input: {
  turnID: string
  attempts: number
  afterMessageID: string
  nextAttemptAt: number
}): Promise<number | undefined> {
  return store.update((state) => {
    const retry = state.turnRetry
    if (state.turnID !== input.turnID || !retry || retry.turnID !== input.turnID ||
      retry.attempts !== input.attempts || retry.afterMessageID !== input.afterMessageID ||
      retry.promptedAt !== undefined || retry.supersededAt !== undefined || retry.delivery !== undefined) {
      return { result: undefined }
    }
    const promptFailures = (retry.promptFailures ?? 0) + 1
    return {
      next: { ...state, turnRetry: { ...retry, promptFailures, nextAttemptAt: input.nextAttemptAt } },
      result: promptFailures,
    }
  })
}
