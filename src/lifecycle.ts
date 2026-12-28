/**
 * Turn-lifecycle timing rules, kept pure so they can be tested without a
 * Durable Object. The DO applies the action the rules return. The timing rules
 * run in blood/backend/lifecycle.blood.
 */
import { policyBackend as backend } from "./blood/api-policy"
import type { ConversationState } from "./state"

/**
 * A turn that produced no terminal message and no error is abandoned.
 * Thirty minutes, not fifteen: hitting this limit pauses settlement with a
 * dispatched reservation and leaves the conversation stuck until recovery.
 */
export const TURN_TIMEOUT_MS = backend.turnTimeoutMs()
/** A settle left behind by a crash or deploy is reset rather than stranding the DO. */
export const STALE_SETTLE_MS = backend.staleSettleMs()

export type StaleAction = "admission" | "settlement" | "timeout"

/**
 * What an alarm should do about a phase that outlived its work.
 * `pumping` means a poll is running in this instance, so nothing is stale.
 */
export function staleAction(
  state: ConversationState,
  now: number,
  pumping: boolean,
): StaleAction | undefined {
  const code = backend.staleAction({
    phase: state.phase,
    runStartedAt: state.runStartedAt,
    now,
    pumping,
  })
  if (code === 1) return "admission"
  if (code === 2) return "settlement"
  if (code === 3) return "timeout"
  return undefined
}
