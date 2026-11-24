import type { ConversationState } from "./conversation-state"
import type { TurnRecord, TurnState } from "./turns"
import { isTerminalTurn } from "./turns"

type ProgressKind = TurnState | "step_observed" | "stop_requested" | "stop_confirmed" | "stop_settled" | "removed_from_queue"
export interface WorkProgress {
  turnID: string
  kind: ProgressKind
  observedAt: number | null
}

export type WorkAttention = "approval" | "settlement" | "outcome_unknown"

export const workProgressLabel: Record<ProgressKind, string> = {
  queued: "Request queued",
  accepted: "Request accepted",
  dispatched: "Request sent to the runtime",
  running: "Turn started",
  step_observed: "Execution step recorded",
  stop_requested: "Stop requested",
  stop_confirmed: "Interruption confirmed",
  stop_settled: "Turn stopped and usage settled",
  removed_from_queue: "Request removed from queue",
  completed: "Turn completed",
  failed: "Turn failed",
  cancelled: "Turn cancelled",
  unknown: "Turn outcome unknown",
}

export const workAttentionLabel: Record<WorkAttention, string> = {
  approval: "Waiting for approval",
  settlement: "Usage settlement is unresolved. The usage hold remains active.",
  outcome_unknown: "Turn outcome needs review",
}

type Milestone = Omit<WorkProgress, "turnID">

function finishedMilestone(turn: TurnRecord, stopped: boolean): Milestone | undefined {
  if (!isTerminalTurn(turn.state) && turn.state !== "unknown") return undefined
  const observedAt = turn.finishedAt ?? null
  if (turn.state !== "cancelled" || !turn.cancellation?.settled) return { kind: turn.state, observedAt }
  if (stopped) return { kind: "stop_settled", observedAt }
  return { kind: turn.startedAt === undefined ? "removed_from_queue" : "cancelled", observedAt }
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

export function turnProgress(state: ConversationState, turn: TurnRecord): WorkProgress {
  return {
    turnID: turn.id,
    ...(turnMilestone(turn) ?? observedStep(state, turn) ?? {
      kind: turn.state,
      observedAt: acceptanceTime(turn),
    }),
  }
}

function acceptanceTime(turn: TurnRecord): number | null {
  return turn.state === "queued" || turn.state === "accepted" ? turn.acceptedAt : turn.startedAt ?? null
}

function workAttention(state: ConversationState, pendingApprovals: number, turn?: TurnRecord): WorkAttention | null {
  if (state.settlementError && state.budgetReservation) return "settlement"
  if (pendingApprovals > 0) return "approval"
  return turn?.state === "unknown" ? "outcome_unknown" : null
}

export function conversationProgress(state: ConversationState) {
  const pendingApprovals = Object.values(state.pending ?? {}).filter(session => session === state.sessionID).length
  const turn = state.turns?.find(candidate => candidate.id === state.turnID) ?? state.turns?.at(-1)
  return { lastProgress: turn ? turnProgress(state, turn) : null, attention: workAttention(state, pendingApprovals, turn), pendingApprovals }
}
