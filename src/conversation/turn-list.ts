import { backend } from "../blood/backend"
import type { ConversationState } from "../conversation-state"
import type { conversationProgress } from "../work-progress"
import type { PublicTurn } from "../turns"
import { sourceCheckpointStatus } from "./source-checkpoint"

type ListedTurn = PublicTurn & { queuePosition: number | null }

type TurnListView = {
  progress: ReturnType<typeof conversationProgress>
  turns: ListedTurn[]
}

/** Live queue entries stay visible beyond the history window; projection runs in Blood. */
function turnListView(state: ConversationState): TurnListView {
  return backend.turnListView<TurnListView>(state, Date.now())
}

/** A bounded view of work from one stored state record. */
export function turnList(state: ConversationState) {
  const view = turnListView(state)
  return {
    phase: state.phase ?? "idle",
    activeTurnID: state.turnID ?? null,
    queueDepth: (state.queue ?? []).length,
    settlementBlocked: Boolean(state.settlementError && state.budgetReservation),
    checkpointAt: state.checkpointManifest?.createdAt ?? null,
    sourceRecovery: sourceCheckpointStatus(state),
    sessionID: state.sessionID ?? null,
    slackConnected: slackConnected(state),
    ...view.progress,
    turns: view.turns,
  }
}

function slackConnected(state: ConversationState): boolean {
  return Boolean(state.slack || state.slackEngaged || state.transport === "slack")
}

export type ConversationTurnList = ReturnType<typeof turnList>
