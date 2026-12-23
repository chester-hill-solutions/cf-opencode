import { backend } from "./blood/backend"
import type { ConversationState } from "./conversation-state"
import type { AdmissionFailure, TurnRecord, TurnState } from "./turns"
import { settlementStatus, type SettlementStatus } from "./settlement"
import { turnRetryStatus, type TurnRetryStatus } from "./conversation/failure-policy"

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

export type WorkAttention = "approval" | "settlement" | "outcome_unknown"

export const workProgressLabel: Record<ProgressKind, string> = backend.workProgressLabels()

/** Next authorized step after an admission failure, shared by Work and Slack (PublicTurn.nextAction wording). */
export const admissionFailureGuidance: Record<AdmissionFailure, string> = backend.admissionFailureGuidances()

export const workAttentionLabel: Record<WorkAttention, string> = backend.workAttentionLabels()

export function turnProgress(state: ConversationState, turn: TurnRecord): WorkProgress {
  return backend.turnProgress<WorkProgress>(state, turn)
}

export function conversationProgress(state: ConversationState): {
  lastProgress: WorkProgress | null
  attention: WorkAttention | null
  pendingApprovals: number
  settlement: SettlementStatus | null
  retry: TurnRetryStatus | null
} {
  return backend.conversationProgress(state, Date.now())
}

export function turnAttention(state: ConversationState, turn: TurnRecord): WorkAttention | null {
  // A turn can be terminal and still own the active reservation: its output
  // finished while settlement is paused.
  return backend.turnAttention<WorkAttention | null>(state, turn)
}

export function waitCanReturn(turn: { state?: string; attention?: WorkAttention | null } | undefined): boolean {
  return backend.waitCanReturn(turn)
}
