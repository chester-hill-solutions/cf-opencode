/**
 * Project the retry state of an unresolved usage settlement. This is a pure
 * read: it never releases a hold or changes the durable retry schedule. Its
 * only job is to answer, from persisted evidence, whether settlement is moving,
 * waiting, or needs a person. The projection runs in
 * blood/backend/settlement.blood.
 */
import { baseBackend as backend } from "./blood/api-base"
import type { ConversationState } from "./conversation-state"

/** Past this age a paused settlement is polled slowly; before it, every poll counts. */
export const SETTLEMENT_BACKOFF_AFTER_MS = backend.settlementBackoffAfterMs()

export type SettlementState = "progressing" | "retrying" | "needs_operator"

export interface SettlementStatus {
  state: SettlementState
  /** The bounded reason already stored with the pause. */
  reason: string
  attempts: number
  pausedAt: number | null
  lastAttemptAt: number | null
  nextRetryAt: number | null
  /** The usage reservation is still owned by this conversation. */
  hold: boolean
}

export function settlementStatus(state: ConversationState, now = Date.now()): SettlementStatus | null {
  const result = backend.settlementStatus({
    settlementError: state.settlementError === undefined ? null : state.settlementError,
    settlementProgress: state.settlementProgress === undefined ? null : state.settlementProgress,
    closedTurnPresent: state.closedTurn !== undefined,
    hasBudgetReservation: Boolean(state.budgetReservation),
  }, now)
  if (!result.present) return null
  return {
    state: result.state,
    reason: result.reason,
    attempts: result.attempts,
    pausedAt: result.pausedAt,
    lastAttemptAt: result.lastAttemptAt,
    nextRetryAt: result.nextRetryAt,
    hold: result.hold,
  }
}
