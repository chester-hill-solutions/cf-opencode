import type { ConversationState } from "../state"
import { transitionedTurn, turnByID } from "../turns"

/** Captured before prompting. A later read of the active turn cannot identify this request. */
export interface AcceptedDispatch {
  sessionID: string
  reservationID: string
  reservationDate?: string
  turnID?: string
  generation?: number
  detachOnAmbiguity?: boolean
}

/** Older internal callers only report a session and dispatched hold, never a tracked turn. */
export function untrackedDispatch(state: ConversationState): AcceptedDispatch | undefined {
  const hold = state.budgetReservation
  if (state.turnID !== undefined || !state.sessionID || !hold?.dispatched) return undefined
  return { sessionID: state.sessionID, reservationID: hold.reservationID, reservationDate: hold.date }
}

function ownsHold(state: ConversationState, owner: AcceptedDispatch) {
  const hold = state.budgetReservation
  return state.sessionID === owner.sessionID && hold?.dispatched === true &&
    hold.reservationID === owner.reservationID && hold.date === owner.reservationDate
}

function ownsTurn(state: ConversationState, owner: AcceptedDispatch, status: "dispatched" | "running" | "unknown") {
  if (!owner.turnID) return state.turnID === undefined
  const turn = turnByID(state, owner.turnID)
  return turn?.state === status && turn.sessionID === owner.sessionID && turn.reservationID === owner.reservationID
}

export function awaitingAcceptance(state: ConversationState, owner: AcceptedDispatch) {
  if (state.turnID !== owner.turnID || !ownsHold(state, owner)) return false
  if (!owner.turnID && state.phase === "running") return !state.closedTurn
  // Older dispatches persisted before the upgrade can still carry a predecessor's close marker.
  return state.phase === "admitting" && ownsTurn(state, owner, "dispatched")
}

export function ownsDispatchNotice(state: ConversationState, owner: AcceptedDispatch) {
  if (state.phase !== "running" || state.closedTurn || !ownsHold(state, owner)) return false
  if (owner.detachOnAmbiguity) return state.turnID === undefined && ownsTurn(state, owner, "unknown")
  return state.turnID === owner.turnID && ownsTurn(state, owner, "running")
}

/** Immediate failures still belong to the original durable pre-prompt dispatch time. */
function dispatchedStartTime(at?: number): number {
  return typeof at === "number" && Number.isFinite(at) && at > 0 ? at : Date.now()
}

export function acceptedPatch(state: ConversationState, turnBaseline: string | undefined, detach: boolean, runtimeGeneration?: string): Partial<ConversationState> {
  const startedAt = dispatchedStartTime(state.runStartedAt)
  const moved = state.turnID && transitionedTurn(state, state.turnID, {
    state: detach ? "unknown" : "running", startedAt,
    ...(detach ? { finishedAt: Date.now() } : {}),
    ...(runtimeGeneration ? { runtimeGeneration } : {}),
  })
  return {
    phase: "running", runStartedAt: startedAt, turnBaseline,
    lastReply: undefined, lastSlackReply: undefined,
    closedTurn: undefined, turnCompletion: undefined, turnRetry: undefined, blocked: undefined,
    ...(moved ? { turns: moved.next.turns, turnID: detach ? undefined : state.turnID } : {}),
  }
}
