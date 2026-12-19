import type { TurnFailure } from "../messages"
import type { ConversationState } from "../conversation-state"

/**
 * Decide whether a turn that ended with an error can be resumed automatically.
 *
 * Only failures the next attempt can plausibly clear are retryable. Credential,
 * billing, model-selection, content-policy and malformed-request failures stay
 * terminal: repeating them spends budget without changing the outcome. An
 * unrecognised message is terminal as well, because guessing retryability is how
 * a misconfiguration becomes an alarm loop.
 */

/** Same-turn attempts after the first failure. */
export const TURN_RETRY_LIMIT = 3

const RETRY_DELAYS_MS = [5_000, 15_000, 45_000] as const
const LAST_RETRY_DELAY_MS = 45_000

/** A reason safe to place in a continuation prompt or status line. */
export function turnRetryReason(failure: Pick<TurnFailure, "message">): string {
  return failure.message.replace(/\s+/g, " ").trim().slice(0, 240) || "transient runtime failure"
}

export function turnRetryDelay(attempt: number): number {
  const index = Math.min(Math.max(attempt - 1, 0), RETRY_DELAYS_MS.length - 1)
  return RETRY_DELAYS_MS[index] ?? LAST_RETRY_DELAY_MS
}

const TERMINAL = [
  /insufficient|billing|credits?|payment|quota/i,
  /unauthori[sz]ed|forbidden|invalid api key|authentication|credentials?/i,
  /\b(?:401|403)\b/,
  /content[- ]filter|safety|refus/i,
  /invalid request|\b400\b/i,
  /context (?:length|window)|token limit|maximum context/i,
  /model .*(?:not found|not available|does not exist|unknown)|unknown model|no such model/i,
  /cancelled by user|stopped by user|interrupted by user/i,
] as const

const RETRYABLE = [
  /step interrupted/i,
  /plugins? did not finish activating|failed to reload plugins/i,
  /temporarily unavailable|service unavailable|try again|retry/i,
  /transport|network|fetch failed|socket hang up/i,
  /econnreset|econnrefused|etimedout|epipe/i,
  /timed? ?out|timeout/i,
  /rate[ _-]?limit|too many requests|\b429\b/i,
  /\b50[0234]\b/,
  /overloaded|capacity/i,
  /stream (?:was )?interrupted|incomplete[- ]stream/i,
  /container (?:restart|recycl|stopped)|runtime (?:restarted|upgrade)/i,
  /aborted/i,
] as const

export function isRetryableTurnFailure(
  failure: Pick<TurnFailure, "message"> & Partial<Pick<TurnFailure, "kind">>,
): boolean {
  // Recognised structured kinds take precedence over display text. Payloads
  // without a kind (legacy message-only or unrecognised structured tags) retain
  // the bounded message-pattern fallback; an explicit generic failure stays
  // terminal.
  if (failure.kind === "denied_tool" || failure.kind === "intentional_end" || failure.kind === "failure") return false
  if (failure.kind === "transient_interruption") return true
  const message = failure.message
  if (TERMINAL.some((pattern) => pattern.test(message))) return false
  return RETRYABLE.some((pattern) => pattern.test(message))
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
  const retry = state.turnRetry
  if (!retry || retry.turnID !== state.turnID || retry.supersededAt !== undefined) return null
  return {
    attempts: retry.attempts,
    limit: TURN_RETRY_LIMIT,
    nextAttemptAt: retry.nextAttemptAt,
    reason: retry.reason,
    prompted: retry.promptedAt !== undefined,
    ...(retry.delivery ? { delivery: "unknown" as const } : {}),
  }
}
