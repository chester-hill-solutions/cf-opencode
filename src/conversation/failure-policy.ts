import type { TurnFailure } from "../messages"
import type { ConversationState } from "../conversation-state"
import { backend } from "../blood/backend"

/**
 * Decide whether a turn that ended with an error can be resumed automatically.
 *
 * Only failures the next attempt can plausibly clear are retryable. Credential,
 * billing, model-selection, content-policy and malformed-request failures stay
 * terminal: repeating them spends budget without changing the outcome. An
 * unrecognised message is terminal as well, because guessing retryability is how
 * a misconfiguration becomes an alarm loop. The classification runs in
 * blood/backend/failure_policy.blood.
 */

/** Same-turn attempts after the first failure. */
export const TURN_RETRY_LIMIT = backend.turnRetryLimit() as 3

/** A reason safe to place in a continuation prompt or status line. */
export function turnRetryReason(failure: Pick<TurnFailure, "message">): string {
  return backend.turnRetryReason(failure.message)
}

export function turnRetryDelay(attempt: number): number {
  return backend.turnRetryDelay(attempt)
}

export function isRetryableTurnFailure(failure: Pick<TurnFailure, "message">): boolean {
  return backend.isRetryableTurnFailure(failure.message)
}

export interface TurnRetryStatus {
  attempts: number
  limit: number
  nextAttemptAt: number
  reason: string
  /** The resume prompt was delivered; the turn is observing the new step. */
  prompted: boolean
}

/** Bounded caller-facing view of the same-turn retry, or null. */
export function turnRetryStatus(
  state: Pick<ConversationState, "turnRetry" | "turnID">,
): TurnRetryStatus | null {
  const result = backend.turnRetryStatus({
    turnID: state.turnID,
    turnRetry: state.turnRetry,
  })
  if (!result.present) return null
  return {
    attempts: result.attempts,
    limit: result.limit,
    nextAttemptAt: result.nextAttemptAt,
    reason: result.reason,
    prompted: result.prompted,
  }
}
