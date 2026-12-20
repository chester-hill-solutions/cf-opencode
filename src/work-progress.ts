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

type Milestone = Omit<WorkProgress, "turnID">

/** Only the turn's own confirmed stop or its compact receipt carries this evidence. */
export function quotaStopped(turn: TurnRecord): boolean {
  if (turn.state !== "failed" && turn.state !== "cancelled") return false
  if (turn.state === "cancelled" && !(turn.cancellation?.verified && turn.cancellation.observedStop)) return false
  if (turn.blocked) return turn.blocked.code === "quota_exceeded" && turn.blocked.state === "stopped"
  return "quotaStopReceipt" in turn && turn.quotaStopReceipt === "quota_stopped"
}

function cancelledProgress(turn: TurnRecord, stopped: boolean) {
  if (stopped && (turn.failureReason === "session_missing" || quotaStopped(turn))) return "stop_confirmed"
  if (!turn.cancellation?.settled) return "cancelled"
  if (!stopped) return turn.startedAt === undefined ? "removed_from_queue" : "cancelled"
  return turn.repositoryUsageUnknown || turn.failureReason === "operator_abandoned" ? "stop_confirmed" : "stop_settled"
}

function observedProgress(turn: TurnRecord) {
  if (turn.observedOutcome === undefined || turn.finishedAt === undefined) return "unknown"
  if (turn.cancellation?.verified === true && turn.cancellation.observedStop) return "stop_confirmed"
  const outcome = turn.observedOutcome
  return outcome === "completed" || outcome === "failed" ? outcome : "unknown"
}

function finishedMilestone(turn: TurnRecord, stopped: boolean): Milestone | undefined {
  if (!isTerminalTurn(turn.state) && turn.state !== "unknown") return undefined
  const observedAt = turn.finishedAt ?? null
  if (turn.state === "unknown") return { kind: observedProgress(turn), observedAt }
  return { kind: turn.state === "cancelled" ? cancelledProgress(turn, stopped) : turn.state, observedAt }
}

function turnMilestone(turn: TurnRecord): Milestone | undefined {
  const stop = turn.cancellation
  const stopped = stop?.verified === true && stop.observedStop
  const finished = finishedMilestone(turn, stopped)
  if (finished) return finished
  if (stopped) return { kind: "stop_confirmed", observedAt: stop.observedAt ?? null }
  if (stop?.requested) return { kind: "stop_requested", observedAt: stop.requestedAt ?? null }
  return undefined
}

/** A retained step belongs to this dispatch only when its session and execution fences match. */
function observedStep(state: ConversationState, turn: TurnRecord) {
  if (turn.state !== "running" && turn.state !== "dispatched") return undefined
  const execution = state.usageExecution
  if (!execution || state.turnID !== turn.id || execution.sessionID !== turn.sessionID || execution.sessionID !== state.sessionID) return undefined
  return stepMilestone(execution, turn.executionBaseline)
}

function stepMilestone(execution: NonNullable<ConversationState["usageExecution"]>, baseline: number | undefined) {
  if (baseline === undefined || execution.startedSeq <= baseline || execution.latestStepSeq <= execution.startedSeq) return undefined
  if (execution.terminalSeq > execution.startedSeq && execution.latestStepSeq >= execution.terminalSeq) return undefined
  return { kind: "step_observed" as const, observedAt: execution.latestStepAt ?? null }
}

function activeToolTurn(state: ConversationState, turn: TurnRecord): boolean {
  return (turn.state === "running" || turn.state === "dispatched") && state.turnID === turn.id &&
    Boolean(turn.sessionID && turn.sessionID === state.sessionID)
}

function observedActivity(state: ConversationState, turn: TurnRecord): Milestone | undefined {
  const step = observedStep(state, turn)
  if (!activeToolTurn(state, turn)) return step
  const toolAt = turn.lastToolActivityAt
  if (typeof toolAt !== "number" || !Number.isFinite(toolAt) || (step?.observedAt ?? 0) >= toolAt) return step
  return { kind: "tool_observed", observedAt: toolAt }
}

/**
 * A durable completion receipt outlives the accounting that has not caught up.
 * It never outranks an explicit stop or a recorded terminal state.
 */
function completionMilestone(state: ConversationState, turn: TurnRecord): Milestone | undefined {
  const completion = state.turnCompletion
  if (!completion || completion.turnID !== turn.id || isTerminalTurn(turn.state)) return undefined
  return {
    kind: completion.outcome === "failed" ? "failed_unsettled" : "completed_unsettled",
    observedAt: completion.at,
  }
}

function retryMilestone(state: ConversationState, turn: TurnRecord): Milestone | undefined {
  const retry = state.turnRetry
  if (!retry || retry.turnID !== turn.id || retry.supersededAt !== undefined || retry.delivery !== undefined) {
    return undefined
  }
  return { kind: "retrying", observedAt: retry.nextAttemptAt }
}

export function turnProgress(state: ConversationState, turn: TurnRecord): WorkProgress {
  return {
    turnID: turn.id,
    ...(turnMilestone(turn) ?? retryMilestone(state, turn) ?? completionMilestone(state, turn) ?? observedActivity(state, turn) ?? {
      kind: turn.state,
      observedAt: acceptanceTime(turn),
    }),
  }
}

/** Provider settlement can precede the native receipt on the same turn. */
export function withNativeUsage(progress: WorkProgress, usage?: NativeExecutionSummary): WorkProgress {
  return progress.kind === "stop_settled" && usage?.state === "pending"
    ? { ...progress, kind: "stop_confirmed" } : progress
}

function acceptanceTime(turn: TurnRecord): number | null {
  return turn.state === "queued" || turn.state === "accepted" ? turn.acceptedAt : turn.startedAt ?? null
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
  return Boolean(turn && (turn.attention || ["completed", "failed", "cancelled", "unknown"].includes(turn.state ?? "")))
}
