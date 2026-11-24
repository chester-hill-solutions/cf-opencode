import type { ConversationState } from "./conversation-state"

/**
 * Project the retry state of an unresolved usage settlement. This is a pure
 * read: it never releases a hold or changes the durable retry schedule. Its
 * only job is to answer, from persisted evidence, whether settlement is moving,
 * waiting, or needs a person.
 */

/** Past this age a paused settlement is polled slowly; before it, every poll counts. */
export const SETTLEMENT_BACKOFF_AFTER_MS = 20 * 60_000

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

function timestamp(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : null
}

function settlementState(
  state: ConversationState,
  pausedAt: number | null,
  now: number,
): SettlementState {
  // A closed turn or an exhausted counter is the durable statement that no
  // further observation will touch this settlement; elapsed time alone is not.
  if (state.settlementProgress?.exhausted === true || state.closedTurn !== undefined) return "needs_operator"
  // Without a recorded pause a caller cannot prove a retry is imminent; report
  // the wait rather than claim progress.
  if (pausedAt === null) return "retrying"
  return now - pausedAt < SETTLEMENT_BACKOFF_AFTER_MS ? "progressing" : "retrying"
}

export function settlementStatus(state: ConversationState, now = Date.now()): SettlementStatus | null {
  const reason = state.settlementError
  if (!reason) return null
  const progress = state.settlementProgress
  const pausedAt = timestamp(progress?.pausedAt)
  return {
    state: settlementState(state, pausedAt, now),
    reason,
    attempts: progress?.attempts ?? 0,
    pausedAt,
    lastAttemptAt: timestamp(progress?.lastAttemptAt),
    nextRetryAt: timestamp(progress?.nextRetryAt),
    hold: Boolean(state.budgetReservation),
  }
}
