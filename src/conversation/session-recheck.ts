import { ConversationStore, type ConversationState, type KeyValueStorage } from "../state"
import { writeState } from "../turn-receipts"
import { hasVerifiedStop, transitionedTurn, turnByID, type TurnRecord } from "../turns"
import { STALE_SETTLE_MS, TURN_TIMEOUT_MS } from "../lifecycle"
import type { ConversationTransactionStorage } from "./mutation"
import type { ConversationJobPayload } from "./job-descriptors"

export const SESSION_RECHECK = "turnMissingRecheck"
const RUNTIME_UNVERIFIED = "Cannot verify which runtime reported the missing session. Operator review required."

export class RecheckConflict extends Error {
  constructor() { super("Recovery snapshot changed. Check the current session before retrying.") }
}

interface Recheck {
  epoch: number
  owner: string
  status: "pending" | "verifying" | "paused"
  pausedAt?: number
}

type Observe = (at: number, payload: ConversationJobPayload) => Promise<void>
interface RecheckHost {
  storage: ConversationTransactionStorage
  scheduler: { schedule(kind: "turn:observe", at: number, payload: ConversationJobPayload): Promise<void> }
}

function observation(host: RecheckHost): Observe {
  return (at, payload) => host.scheduler.schedule("turn:observe", at, payload)
}

/** Phase and cancellation evidence may advance without changing dispatch identity. */
export function dispatchOwner(state: ConversationState) {
  const turn = state.turnID ? turnByID(state, state.turnID) : undefined
  const hold = state.budgetReservation
  return JSON.stringify([
    state.sessionID, state.turnID, state.runStartedAt, hold?.reservationID, hold?.date, hold?.dispatched,
    turn?.acceptedAt, turn?.startedAt, turn?.sessionID, turn?.reservationID,
  ])
}

export function exhaustedProgress(state: ConversationState) {
  const previous = state.settlementProgress
  const now = Date.now()
  return {
    pausedAt: previous?.pausedAt ?? now,
    lastAttemptAt: previous?.lastAttemptAt ?? now,
    attempts: previous?.attempts ?? 1,
    exhausted: true as const,
  }
}

export async function currentDispatch(txn: KeyValueStorage, observed: ConversationState, epoch: number) {
  const [state, currentEpoch, sealed] = await Promise.all([
    new ConversationStore(txn).recoveryState(), txn.get<number>("conversationJobEpoch"), txn.get<boolean>("lifecycleJobsSealed"),
  ])
  if (sealed || currentEpoch !== epoch || state.closedTurn) return
  if (state.phase !== "running" && state.phase !== "settling") return
  if (dispatchOwner(state) === dispatchOwner(observed)) return state
  return undefined
}

function matches(check: Recheck | undefined, state: ConversationState, epoch: number): check is Recheck {
  return check?.epoch === epoch && check.owner === dispatchOwner(state)
}

/** A stream must not race the scheduler's context-only verification or bypass a pause. */
export async function streamBlocked(storage: KeyValueStorage): Promise<boolean> {
  const check = await storage.get<Recheck>(SESSION_RECHECK)
  if (!check) return false
  const [state, epoch] = await Promise.all([
    new ConversationStore(storage).recoveryState(), storage.get<number>("conversationJobEpoch"),
  ])
  return epoch !== undefined && matches(check, state, epoch)
}

function usableTime(value: number | undefined, now: number): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 && value <= now
}

function unheldDeadline(state: ConversationState, pausedAt: number, now: number) {
  const turn = state.turnID ? turnByID(state, state.turnID) : undefined
  const started = [state.runStartedAt, turn?.startedAt].find(value => usableTime(value, now)) ?? pausedAt
  if (state.phase === "settling") return started + STALE_SETTLE_MS + 1
  const activity = turn?.lastToolActivityAt
  return Math.max(started, usableTime(activity, now) ? activity : started) + TURN_TIMEOUT_MS + 1
}

function dispatchCompletion(state: ConversationState, turn: TurnRecord) {
  const receipt = state.turnCompletion
  if (!turn.sessionID || receipt?.turnID !== turn.id || receipt.sessionID !== turn.sessionID) return
  if (receipt.outcome === "completed" || receipt.outcome === "failed") return receipt
  return undefined
}

function observedResult(state: ConversationState, turn: TurnRecord, now: number): Pick<TurnRecord, "observedOutcome" | "finishedAt"> {
  const start = Math.max(turn.acceptedAt, turn.startedAt ?? 0, state.runStartedAt ?? 0)
  const valid = (at?: number): at is number => usableTime(at, now) && at >= start
  if (hasVerifiedStop(turn)) {
    const at = turn.cancellation?.observedAt
    return { observedOutcome: "unknown", finishedAt: valid(at) ? at : now }
  }
  const receipt = dispatchCompletion(state, turn)
  if (receipt && valid(receipt.at)) return { observedOutcome: receipt.outcome, finishedAt: receipt.at }
  return { observedOutcome: "unknown", finishedAt: now }
}

/** End only the observation. No evidence authorizes stopping the runtime or clearing permissions. */
function unheldOutcome(state: ConversationState, now: number): ConversationState {
  const turn = state.turnID ? turnByID(state, state.turnID) : undefined
  const active = turn && turn.sessionID === state.sessionID && (turn.state === "running" || turn.state === "dispatched")
  const moved = active ? transitionedTurn(state, turn.id, { state: "unknown", ...observedResult(state, turn, now) }) : undefined
  return { ...(moved?.next ?? state), phase: "idle", turnID: undefined, runStartedAt: undefined, turnRetry: undefined }
}

/** No reservation means no operator retry. Wait for the existing deadline without polling. */
async function awaitUnheldDeadline(txn: KeyValueStorage, state: ConversationState, check: Recheck, observe: Observe) {
  const now = Date.now()
  const pausedAt = usableTime(check.pausedAt, now) ? check.pausedAt : now
  const due = unheldDeadline(state, pausedAt, now)
  if (now < due) {
    await txn.put(SESSION_RECHECK, { ...check, status: "paused", pausedAt })
    await observe(due, { sessionID: state.sessionID, reason: "runtime-recheck-expiry" })
    return
  }
  await writeState(txn, state, unheldOutcome(state, now), {})
  await txn.delete(SESSION_RECHECK)
}

async function pause(txn: KeyValueStorage, state: ConversationState, check: Recheck, observe: Observe) {
  if (!state.budgetReservation) return awaitUnheldDeadline(txn, state, check, observe)
  await txn.put(SESSION_RECHECK, { ...check, status: "paused" })
  await writeState(txn, state, { ...state, settlementError: RUNTIME_UNVERIFIED, settlementProgress: exhaustedProgress(state) }, {})
}

/** The marker and wake commit together. Replacing the wake cannot grant a second check. */
export async function deferMissingSession(
  txn: KeyValueStorage, state: ConversationState, epoch: number, observe: Observe,
) {
  const existing = await txn.get<Recheck>(SESSION_RECHECK)
  if (matches(existing, state, epoch)) return pause(txn, state, existing, observe)
  await txn.put(SESSION_RECHECK, { owner: dispatchOwner(state), epoch, status: "pending" })
  await observe(Date.now() + 2_000, {
    sessionID: state.sessionID, reservationID: state.budgetReservation?.reservationID,
    reservationDate: state.budgetReservation?.date, reason: "runtime-recheck",
  })
}

/** An interrupted read cannot safely be repeated on every startup. */
export async function claimRecheck(host: RecheckHost, observed: ConversationState, epoch: number, reason?: string) {
  const expiry = reason === "runtime-recheck-expiry"
  if (!await host.storage.get(SESSION_RECHECK)) return expiry ? "skip" : "ordinary"
  return host.storage.transaction(async txn => {
    const state = await currentDispatch(txn, observed, epoch)
    if (!state) return "skip"
    const check = await txn.get<Recheck>(SESSION_RECHECK)
    if (expiry && (!matches(check, state, epoch) || check.status !== "paused")) return "skip"
    if (!matches(check, state, epoch)) {
      await txn.delete(SESSION_RECHECK)
      return "ordinary"
    }
    if (check.status === "paused" && state.budgetReservation) return "skip"
    if (check.status !== "pending" || !state.sessionID) {
      await pause(txn, state, check, observation(host))
      return "skip"
    }
    await txn.put(SESSION_RECHECK, { ...check, status: "verifying" })
    return { sessionID: state.sessionID }
  })
}

export function finishRecheck(host: RecheckHost, observed: ConversationState, epoch: number, succeeded: boolean) {
  return host.storage.transaction(async txn => {
    const [state, check] = await Promise.all([
      currentDispatch(txn, observed, epoch), txn.get<Recheck>(SESSION_RECHECK),
    ])
    if (!state || !matches(check, state, epoch) || check.status !== "verifying") return false
    if (succeeded) await txn.delete(SESSION_RECHECK)
    else await pause(txn, state, check, observation(host))
    return succeeded
  })
}

export interface RecheckPause { owner: string; epoch?: number }

/** Capture the dispatch used to compute the operator's snapshot, before any authority reads. */
export async function captureRecheckPause(storage: KeyValueStorage, state: ConversationState): Promise<RecheckPause | undefined> {
  if (state.settlementError !== RUNTIME_UNVERIFIED) return
  return { owner: dispatchOwner(state), epoch: await storage.get<number>("conversationJobEpoch") }
}

/** Authorize one more context read, never an ordinary pump that could resume a prompt. */
export async function retryRecheckPause(txn: KeyValueStorage, state: ConversationState, epoch: number, captured: RecheckPause | undefined) {
  if (!captured && state.settlementError !== RUNTIME_UNVERIFIED) return false
  if (!captured || captured.epoch !== epoch || captured.owner !== dispatchOwner(state) ||
    state.settlementError !== RUNTIME_UNVERIFIED) throw new RecheckConflict()
  const check = await txn.get<Recheck>(SESSION_RECHECK)
  if (!matches(check, state, epoch) || check.status !== "paused") throw new RecheckConflict()
  await txn.put(SESSION_RECHECK, { ...check, status: "pending" })
  return true
}
