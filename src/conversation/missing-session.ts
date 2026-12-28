import { baseBackend as backend } from "../blood/api-base"
import { ClientError } from "@opencode/client"
import type { ConversationEvent } from "../events"
import { logEvent } from "../log"
import type { ContainerPort } from "../opencode"
import type { ConversationStore, ConversationState } from "../state"
import { writeState } from "../turn-receipts"
import { consistentOwner, orphanFreeState, recoveryOwner } from "../recovery"
import { hasVerifiedStop, transitionedTurn, turnByID } from "../turns"
import type { ConversationTransactionStorage } from "./mutation"
import type { ConversationJobPayload } from "./jobs"
import type { SessionPoll } from "./session-observation"
import { currentDispatch, deferMissingSession, exhaustedProgress, SESSION_RECHECK } from "./session-recheck"
import { jobFailureReason } from "./scheduler"

/**
 * Bounded outcome of a turn whose session the runtime no longer has. The
 * provider may have billed the dispatch, so the spend is not measured here; an
 * operator retires a retained reservation explicitly.
 */
const MISSING_SESSION_MESSAGES = backend.recoveryMissingSessionConstants<{ failed: string; retained: string }>({})
export const MISSING_SESSION_FAILED = MISSING_SESSION_MESSAGES.failed as "the runtime no longer knows this session, so the turn cannot be observed"
export const MISSING_SESSION_RETAINED = MISSING_SESSION_MESSAGES.retained as "runtime no longer knows this session; reservation retained for operator reconciliation"
export const MISSING_SESSION_UNVERIFIED = "Cannot verify ownership of the missing session. Operator review required."

export interface PollRuntime {
  port: ContainerPort
  generation?: string
}

/** Scoped to the failing context read. A port is never serialized into the job. */
export class MissingSessionPoll extends Error {
  constructor(readonly runtime: PollRuntime) { super("Session not found") }
}

export interface MissingSessionPorts {
  conversationID: string
  store: ConversationStore
  storage: ConversationTransactionStorage
  native: boolean
  exclusive<T>(work: () => Promise<T>): Promise<T>
  ownsRuntime(borrow: PollRuntime): boolean
  observe(at: number, payload: ConversationJobPayload): Promise<void>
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

/** Only a context read can establish which runtime lost a session. */
export function guardClientRecovery(error: unknown, used: PollRuntime | undefined, poll: SessionPoll | undefined, recoverOnRejection: boolean) {
  if (used && poll && isSessionMissing(error)) {
    if (poll === "permission") throw error
    throw new MissingSessionPoll(used)
  }
  // An inconclusive verification belongs to the durable recheck, even on transport failure.
  if (poll === "recheck") throw error
  if (!recoverOnRejection && !(error instanceof ClientError && error.reason === "Transport")) throw error
}

function observedTurn(state: ConversationState) {
  return state.turnID ? turnByID(state, state.turnID) : undefined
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
function closeDispatch(ports: MissingSessionPorts, observed: ConversationState, epoch: number, owns: () => boolean) {
  return ports.storage.transaction(async txn => {
    const state = await currentDispatch(txn, observed, epoch)
    if (!state) return
    if (!verifiedDispatch(state)) {
      await txn.delete(SESSION_RECHECK)
      await writeState(txn, state, {
        ...state,
        settlementError: MISSING_SESSION_UNVERIFIED,
        settlementProgress: exhaustedProgress(state),
      }, {})
      return null
    }
    if (!owns()) {
      await deferMissingSession(txn, state, epoch, ports.observe)
      return
    }
    const next = { ...state, ...closingPatch(state) }
    await writeState(txn, state, next, {})
    await txn.delete(SESSION_RECHECK)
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

/** Keep the runtime gate until lease cleanup. Never prepare or borrow inside it. */
async function closeAndStop(ports: MissingSessionPorts, observed: ConversationState, epoch: number, owns: () => boolean) {
  const closed = await closeDispatch(ports, observed, epoch, owns)
  if (closed === null) throw new Error("Session not found. Turn ownership is unverified.")
  const current = async () => closed !== undefined && closedOwner(await ports.store.recoveryState(), observed.turnID) === closed
  if (!closed || !await current() || !owns()) return
  const stopped = await ports.stopRuntime().catch(() => false)
  if (!await current()) return
  const released = stopped && await ports.releaseLease().catch(() => false)
  return { closed, current, stopped, released }
}

/** Called under the admission lock. An old poll cannot close or notify a successor. */
export async function settleMissingSession(
  ports: MissingSessionPorts, error: unknown, observed: ConversationState, epoch: number | undefined,
): Promise<boolean> {
  if (!isSessionMissing(error)) return false
  if (epoch === undefined) return true
  const owns = () => !ports.native || (error instanceof MissingSessionPoll && ports.ownsRuntime(error.runtime))
  const close = () => closeAndStop(ports, observed, epoch, owns)
  const result = await (ports.native ? ports.exclusive(close) : close())
  if (!result) return true
  const { closed, current, stopped, released } = result
  const report = backend.recoveryMissingSessionReport<{ counter: string }>({ stopped, released })
  await ports.count(report.counter).catch(() => undefined)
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
