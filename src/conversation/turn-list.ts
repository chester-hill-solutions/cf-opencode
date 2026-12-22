import type { ConversationState } from "../conversation-state"
import { publicTurn, reconcileLostQueueTurn } from "../turns"
import { conversationProgress } from "../work-progress"
import { sourceCheckpointStatus } from "./source-checkpoint"
import type { TurnDeadlinePreview } from "../turn-deadline"

const RECENT_TURNS = 20

/** Live queue entries stay visible beyond the history window. */
function listedTurns(state: ConversationState, queue: NonNullable<ConversationState["queue"]>) {
  const positions = new Map(queue.map((entry, index) => [entry.turnID, index + 1]))
  const records = state.turns ?? []
  const recent = new Set(records.slice(-RECENT_TURNS).map((turn) => turn.id))
  const completion = state.turnCompletion
  return records.filter(({ id }) => recent.has(id) || id === state.turnID || positions.has(id))
    .reverse()
    .map((turn) => ({
      ...publicTurn(reconcileLostQueueTurn(state, turn), {
        activeReservationID: state.budgetReservation?.reservationID,
        ...(completion?.turnID === turn.id
          ? { completion: { at: completion.at, outcome: completion.outcome } }
          : {}),
      }),
      queuePosition: positions.get(turn.id) ?? null,
    }))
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
    turns: listedTurns(state, state.queue ?? []),
  }
}

export function slackConnected(state: ConversationState): boolean {
  return Boolean(state.slack || state.slackEngaged || state.transport === "slack")
}

export type ConversationTurnList = ReturnType<typeof turnList>
