import type { ConversationState } from "../conversation-state"
import { publicTurn } from "../turns"
import { conversationProgress } from "../work-progress"

const RECENT_TURNS = 20

/** Live queue entries stay visible beyond the history window. */
function listedTurns(state: ConversationState, queue: NonNullable<ConversationState["queue"]>) {
  const positions = new Map(queue.map((entry, index) => [entry.turnID, index + 1]))
  const records = state.turns ?? []
  const recent = new Set(records.slice(-RECENT_TURNS).map((turn) => turn.id))
  return records.filter(({ id }) => recent.has(id) || id === state.turnID || positions.has(id))
    .reverse()
    .map((turn) => ({
      ...publicTurn(turn, { activeReservationID: state.budgetReservation?.reservationID }),
      queuePosition: positions.get(turn.id) ?? null,
    }))
}

/** A bounded view of work from one stored state record. */
export function turnList(state: ConversationState) {
  const queue = state.queue ?? []
  return {
    phase: state.phase ?? "idle",
    activeTurnID: state.turnID ?? null,
    queueDepth: queue.length,
    settlementBlocked: Boolean(state.settlementError && state.budgetReservation),
    checkpointAt: state.checkpointManifest?.createdAt ?? null,
    sessionID: state.sessionID ?? null,
    slackConnected: Boolean(state.slack || state.slackEngaged || state.transport === "slack"),
    ...conversationProgress(state),
    turns: listedTurns(state, queue),
  }
}

export type ConversationTurnList = ReturnType<typeof turnList>
