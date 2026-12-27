import type { ConversationState } from "./state"
import { previewTurnDeadline, type TurnDeadlineContext, type TurnDeadlinePreview } from "./turn-deadline"
import { baseBackend as backend } from "./blood/api-base"

export interface PersistedTurnTimeout {
  sessionID?: string
  runStartedAt?: number
  observedAt?: number
}

export interface TurnObservation {
  policy: "observe_and_alert"
  thresholdMs: number
  executionDeadlineEnforced: false
  runStartedAt: number | null
  elapsedMs: number | null
  overdue: boolean
  timeoutObserved: boolean
  timeoutObservedAt: number | null
  settlement: "active" | "paused" | "settled" | "unknown"
  deadlinePreview?: TurnDeadlinePreview
}

/**
 * Project persisted turn evidence for status surfaces. This is observational:
 * crossing the threshold never implies that provider execution was stopped.
 */
export function projectTurnObservation(
  state: ConversationState,
  now: number,
  timeout?: PersistedTurnTimeout | null,
  context?: TurnDeadlineContext,
): TurnObservation {
  const observation = backend.projectTurnObservation<TurnObservation>(state, now, timeout)
  const deadlinePreview = previewTurnDeadline(state, now, context)
  return deadlinePreview ? { ...observation, deadlinePreview } : observation
}
