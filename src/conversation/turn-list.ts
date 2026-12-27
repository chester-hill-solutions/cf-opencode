import { turnsBackend as backend } from "../blood/api-turns"
import type { ConversationState } from "../conversation-state"
import { applyTurnEvidence, type PublicTurn } from "../turns"
import { conversationProgress } from "../work-progress"
import { sourceCheckpointStatus } from "./source-checkpoint"
import type { TurnDeadlinePreview } from "../turn-deadline"

type ListedTurn = PublicTurn & { queuePosition: number | null }

/** Blood selects recent and live turns; match the same evidence as exact-turn reads. */
function listedTurns(state: ConversationState) {
  const records = new Map(state.turns?.map(turn => [turn.id, turn]))
  return backend.turnListTurns<ListedTurn[]>(state).map(view => {
    const turn = records.get(view.id)
    return turn ? applyTurnEvidence(turn, view) : view
  })
}

/** A bounded view of work from one stored state record. */
export function turnList(state: ConversationState, deadline?: TurnDeadlinePreview) {
  return {
    phase: state.phase ?? "idle",
    activeTurnID: state.turnID ?? null,
    queueDepth: (state.queue ?? []).length,
    settlementBlocked: Boolean(state.settlementError && state.budgetReservation),
    checkpointAt: state.checkpointManifest?.createdAt ?? null,
    sourceRecovery: sourceCheckpointStatus(state),
    sessionID: state.sessionID ?? null,
    slackConnected: slackConnected(state),
    ...conversationProgress(state),
    ...(deadline ? { deadline } : {}),
    turns: listedTurns(state),
  }
}

export function slackConnected(state: ConversationState): boolean {
  return Boolean(state.slack || state.slackEngaged || state.transport === "slack")
}

export type ConversationTurnList = ReturnType<typeof turnList>
