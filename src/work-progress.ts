import { turnsBackend as backend } from "./blood/api-turns"
import type { NativeExecutionSummary } from "./native-execution"
import type { ConversationState } from "./conversation-state"
import type { AdmissionFailure, TurnRecord, TurnState } from "./turns"
import { isTerminalTurn, reconcileLostQueueTurn } from "./turn-policy"
import { settlementStatus } from "./settlement"
import { turnRetryStatus } from "./conversation/failure-policy"

export { settlementStatus }
export type { SettlementState, SettlementStatus } from "./settlement"
export { turnRetryStatus }
export type { TurnRetryStatus } from "./conversation/failure-policy"

type ProgressKind = TurnState | "step_observed" | "tool_observed" | "completed_unsettled" | "failed_unsettled" | "retrying" |
  "stop_requested" | "stop_confirmed" | "stop_settled" | "removed_from_queue"
export interface WorkProgress {
  turnID: string
  kind: ProgressKind
  observedAt: number | null
}

export type WorkAttention = "approval" | "settlement" | "outcome_unknown" | "quota"

export const workProgressLabel: Record<ProgressKind, string> = backend.workProgressLabels()

/** Next authorized step after an admission failure, shared by Work and Slack (PublicTurn.nextAction wording). */
export const admissionFailureGuidance: Record<AdmissionFailure, string> = backend.admissionFailureGuidances()

export const workAttentionLabel: Record<WorkAttention, string> = backend.workAttentionLabels()
workAttentionLabel.quota = "Blocked or stopped by a named quota limit"

/** Only the turn's own confirmed stop or its compact receipt carries this evidence. */
export function quotaStopped(turn: TurnRecord): boolean {
  if (turn.state !== "failed" && turn.state !== "cancelled") return false
  if (turn.state === "cancelled" && !(turn.cancellation?.verified && turn.cancellation.observedStop)) return false
  if (turn.blocked) return turn.blocked.code === "quota_exceeded" && turn.blocked.state === "stopped"
  return "quotaStopReceipt" in turn && turn.quotaStopReceipt === "quota_stopped"
}

function cancelledProgress(turn: TurnRecord) {
  const stopped = backend.hasVerifiedStop(turn)
  if (stopped && (turn.failureReason === "session_missing" || quotaStopped(turn))) return "stop_confirmed"
  if (!turn.cancellation?.settled) return "cancelled"
  if (!stopped) return turn.startedAt === undefined ? "removed_from_queue" : "cancelled"
  return turn.repositoryUsageUnknown || turn.failureReason === "operator_abandoned" ? "stop_confirmed" : "stop_settled"
}

function observedProgress(turn: TurnRecord) {
  if (turn.observedOutcome === undefined || turn.finishedAt === undefined) return "unknown"
  if (backend.hasVerifiedStop(turn)) return "stop_confirmed"
  const outcome = turn.observedOutcome
  return outcome === "completed" || outcome === "failed" ? outcome : "unknown"
}

export function turnProgress(state: ConversationState, turn: TurnRecord): WorkProgress {
  if (turn.state === "unknown") return { turnID: turn.id, kind: observedProgress(turn), observedAt: turn.finishedAt ?? null }
  if (turn.state === "cancelled") {
    return { turnID: turn.id, kind: cancelledProgress(turn), observedAt: turn.finishedAt ?? null }
  }
  const retry = state.turnRetry
  const inactive = retry?.supersededAt !== undefined || retry?.delivery !== undefined
  return backend.turnProgress<WorkProgress>(inactive ? { ...state, turnRetry: undefined } : state, turn)
}

/** Provider settlement can precede the native receipt on the same turn. */
export function withNativeUsage(progress: WorkProgress, usage?: NativeExecutionSummary): WorkProgress {
  return progress.kind === "stop_settled" && usage?.state === "pending"
    ? { ...progress, kind: "stop_confirmed" } : progress
}

function workAttention(state: ConversationState, pendingApprovals: number, turn?: TurnRecord): WorkAttention | null {
  if (state.blocked) return "quota"
  if (state.settlementError && state.budgetReservation) return "settlement"
  if (pendingApprovals > 0) return "approval"
  return turn?.state === "unknown" && observedProgress(turn) === "unknown" ? "outcome_unknown" : null
}

export function conversationProgress(state: ConversationState) {
  const pendingApprovals = Object.values(state.pending ?? {}).filter(session => session === state.sessionID).length
  const stored = state.turns?.find(candidate => candidate.id === state.turnID) ?? state.turns?.at(-1)
  const turn = stored ? reconcileLostQueueTurn(state, stored) : undefined
  return {
    lastProgress: turn ? turnProgress(state, turn) : null,
    attention: workAttention(state, pendingApprovals, turn),
    pendingApprovals,
    settlement: settlementStatus(state),
    retry: turnRetryStatus(state),
  }
}

export function turnAttention(state: ConversationState, turn: TurnRecord): WorkAttention | null {
  // A turn can be terminal and still own the active reservation: its output
  // finished while settlement is paused. Keep that attention visible on the
  // exact turn instead of only on the conversation.
  if (turn.blocked) return "quota"
  const holdsSettlement = Boolean(state.settlementError && state.budgetReservation &&
    turn.reservationID === state.budgetReservation.reservationID)
  if (isTerminalTurn(turn.state)) return holdsSettlement ? "settlement" : null
  if (state.turnID === turn.id) return conversationProgress(state).attention
  return turn.state === "queued" && state.settlementError && state.budgetReservation ? "settlement" : null
}

export function waitCanReturn(turn: { state?: string; attention?: WorkAttention | null } | undefined): boolean {
  return backend.waitCanReturn(turn)
}
