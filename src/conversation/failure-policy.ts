import type { TurnFailure } from "../messages"
import type { ConversationState } from "../conversation-state"
import { policyBackend as backend } from "../blood/api-policy"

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

export function isRetryableTurnFailure(
  failure: Pick<TurnFailure, "message"> & Partial<Pick<TurnFailure, "kind">>,
): boolean {
  // Recognised structured kinds take precedence over display text. Payloads
  // without a kind (legacy message-only or unrecognised structured tags) retain
  // the bounded message-pattern fallback; an explicit generic failure stays
  // terminal.
  if (failure.kind === "denied_tool" || failure.kind === "intentional_end" || failure.kind === "failure") return false
  if (failure.kind === "transient_interruption") return true
  return backend.isRetryableTurnFailure(failure.message)
}

export interface TurnRetryStatus {
  attempts: number
  limit: number
  nextAttemptAt: number
  reason: string
  /** The resume prompt was delivered; the turn is observing the new step. */
  prompted: boolean
  /** Present when a dispatched resume prompt outcome is unknown (including a crash-left dispatching fence); it is not resent. */
  delivery?: "unknown"
}

/** Bounded caller-facing view of the same-turn retry, or null. */
export function turnRetryStatus(
  state: Pick<ConversationState, "turnRetry" | "turnID">,
): TurnRetryStatus | null {
  if (state.turnRetry?.supersededAt !== undefined) return null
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
    ...(state.turnRetry?.delivery ? { delivery: "unknown" as const } : {}),
  }
}
