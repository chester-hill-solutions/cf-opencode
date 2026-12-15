import type { ConversationEvent } from "../events"
import { logEvent } from "../log"
import { ConversationStore, type ConversationState } from "../state"
import { consistentOwner, orphanFreeState, recoveryOwner } from "../recovery"
import { hasVerifiedStop, transitionedTurn, turnByID } from "../turns"
import type { ConversationTransactionStorage } from "./mutation"
import { jobFailureReason } from "./scheduler"

/**
 * Bounded outcome of a turn whose session the runtime no longer has. The
 * provider may have billed the dispatch, so the spend is not measured here; an
 * operator retires a retained reservation explicitly.
 */
export const MISSING_SESSION_FAILED = "the runtime no longer knows this session, so the turn cannot be observed"
export const MISSING_SESSION_RETAINED = "runtime no longer knows this session; reservation retained for operator reconciliation"
export const MISSING_SESSION_UNVERIFIED = "Cannot verify ownership of the missing session. Operator review required."

export interface MissingSessionPorts {
  conversationID: string
  store: ConversationStore
  storage: ConversationTransactionStorage
  /** Stop the container; false when the stop was not confirmed. */
  stopRuntime(): Promise<boolean>
  /** Release the lease after a confirmed stop. */
  releaseLease(): Promise<boolean>
  count(name: string): Promise<void>
  event(event: ConversationEvent, slackOwner: (state: ConversationState) => boolean): Promise<void>
}

/** The runtime answered that the session this turn observes no longer exists. */
export function isSessionMissing(error: unknown): boolean {
  return jobFailureReason(error) === "session_missing"
}

function observedTurn(state: ConversationState) {
  return state.turnID ? turnByID(state, state.turnID) : undefined
}

/** Phase and cancellation evidence can advance during a poll without changing its owner. */
function dispatchOwner(state: ConversationState) {
  const turn = observedTurn(state)
  return JSON.stringify([
    state.sessionID, state.turnID, state.runStartedAt, state.budgetReservation,
    turn?.acceptedAt, turn?.startedAt, turn?.sessionID, turn?.reservationID,
  ])
}

function exhaustedProgress(state: ConversationState) {
  const previous = state.settlementProgress
  const now = Date.now()
  return {
    pausedAt: previous?.pausedAt ?? now,
    lastAttemptAt: previous?.lastAttemptAt ?? now,
    attempts: previous?.attempts ?? 1,
    exhausted: true as const,
  }
}

function closingPatch(state: ConversationState): Partial<ConversationState> {
  const turn = observedTurn(state)
  const at = Date.now()
  const moved = turn && transitionedTurn(state, turn.id, {
    state: hasVerifiedStop(turn) ? "cancelled" : "failed",
    finishedAt: at,
    failureReason: "session_missing",
  })
  const retained = state.budgetReservation?.dispatched === true
  return {
    ...(moved ? { turns: moved.next.turns } : {}),
    phase: "idle",
    runStartedAt: undefined,
    settlementError: retained ? MISSING_SESSION_RETAINED : undefined,
    settlementProgress: retained && state.settlementProgress ? exhaustedProgress(state) : undefined,
    turnRetry: undefined,
    closedTurn: retained ? { at, reason: "session_missing", sessionID: state.sessionID } : undefined,
    turnID: undefined,
    lastTurnError: MISSING_SESSION_FAILED,
    reportedError: "session_missing",
    ...orphanFreeState(state),
  }
}

function closedOwner(state: ConversationState, turnID?: string) {
  const turn = turnID ? turnByID(state, turnID) : undefined
  return JSON.stringify([recoveryOwner(state), state.closedTurn, state.reportedError, turn?.finishedAt, turn?.failureReason])
}

function verifiedDispatch(state: ConversationState) {
  if (!state.sessionID || !consistentOwner(state)) return false
  if (state.turnID === undefined) return true
  const turn = turnByID(state, state.turnID)
  // Legacy sessions can have a cursor but no turn history or reservation.
  if (!turn) return !state.turns?.length && !state.budgetReservation
  return turn.sessionID === state.sessionID && (turn.state === "running" || turn.state === "dispatched")
}

/** Never stop the runtime unless the exact failed poll and its closure committed together. */
function closeDispatch(ports: MissingSessionPorts, observed: ConversationState) {
  return ports.storage.transaction(async txn => {
    const store = new ConversationStore(txn)
    const state = await store.recoveryState()
    if (state.closedTurn || (state.phase !== "running" && state.phase !== "settling")) return
    if (dispatchOwner(state) !== dispatchOwner(observed)) return
    if (!verifiedDispatch(state)) {
      await store.patch({
        settlementError: MISSING_SESSION_UNVERIFIED,
        settlementProgress: exhaustedProgress(state),
      })
      return null
    }
    const next = await store.patch(closingPatch(state))
    return closedOwner(next, observed.turnID)
  })
}

function slackDestination(state: ConversationState) {
  return JSON.stringify([state.transport, state.slack?.channel, state.slack?.replyTs])
}

function missingNotice(retained: boolean, stopped: boolean, released: boolean) {
  const message = "The runtime lost this session." + (retained ? " The usage hold remains active." : "")
  if (!stopped) return message + " The runtime stop could not be confirmed."
  return released ? message : message + " The runtime stopped, but lease release could not be confirmed."
}

/** Called under the admission lock. An old poll cannot close or notify a successor. */
export async function settleMissingSession(ports: MissingSessionPorts, error: unknown, observed: ConversationState): Promise<boolean> {
  if (!isSessionMissing(error)) return false
  const closed = await closeDispatch(ports, observed)
  if (closed === null) throw new Error("Session not found. Turn ownership is unverified.")
  const current = async () => closed !== undefined && closedOwner(await ports.store.recoveryState(), observed.turnID) === closed
  if (!await current()) return true
  const stopped = await ports.stopRuntime().catch(() => false)
  if (!await current()) return true
  const released = stopped && await ports.releaseLease().catch(() => false)
  await ports.count(released ? "turn.session_missing" : "turn.session_missing.runtime_retained").catch(() => undefined)
  const reservationRetained = observed.budgetReservation?.dispatched === true
  logEvent("session.missing", {
    conversationID: ports.conversationID,
    sessionID: observed.sessionID,
    reservationRetained,
    stopped,
    released,
  })
  if (!await current()) return true
  await ports.event({
    type: "error",
    turnID: observedTurn(observed)?.id,
    message: missingNotice(reservationRetained, stopped, released),
  }, state => closedOwner(state, observed.turnID) === closed && slackDestination(state) === slackDestination(observed)).catch(() => undefined)
  return true
}
