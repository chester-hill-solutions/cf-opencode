import type { WorkAttention } from "../../../src/work-progress"
import type { AdmissionFailure, TurnState } from "../../../src/turns"

type ProgressKind = TurnState | "step_observed" | "tool_observed" | "completed_unsettled" | "failed_unsettled" | "retrying" |
  "stop_requested" | "stop_confirmed" | "stop_settled" | "removed_from_queue"

export const workProgressLabel: Record<ProgressKind, string> = {
  queued: "Request queued",
  accepted: "Request accepted",
  dispatched: "Request sent to the runtime",
  running: "Turn started",
  step_observed: "Execution step recorded",
  tool_observed: "Tool activity observed",
  stop_requested: "Stop requested",
  stop_confirmed: "Interruption confirmed",
  stop_settled: "Turn stopped and usage settled",
  removed_from_queue: "Request removed from queue",
  retrying: "Transient failure; retrying automatically",
  completed_unsettled: "Turn completed; usage settlement pending",
  failed_unsettled: "Turn ended with an error; usage settlement pending",
  completed: "Turn completed",
  failed: "Turn failed",
  cancelled: "Turn cancelled",
  unknown: "Turn outcome unknown",
}

/** Next authorized step after an admission failure, shared by Work and Slack (PublicTurn.nextAction wording). */
export const admissionFailureGuidance: Record<AdmissionFailure, string> = {
  session_start_retry_limit: "The session could not start after retries. Resolve the startup failure, then submit again with a new key.",
  queue_entry_lost: "The queued request was lost before it started. Resolve the startup failure, then submit again with a new key.",
  model_unavailable: "The selected model is unavailable. Choose an available model, then submit again with a new key.",
}

export const workAttentionLabel: Record<WorkAttention, string> = {
  approval: "Waiting for approval",
  settlement: "Usage settlement is unresolved. The usage hold remains active.",
  outcome_unknown: "Turn outcome needs review",
  quota: "Blocked or stopped by a named quota limit",
}
