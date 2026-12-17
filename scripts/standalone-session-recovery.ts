import { sameConversationJobOwner } from "../src/conversation/job-descriptors"
import type { ConversationTransactionStorage } from "../src/conversation/mutation"
import { isEmbeddedSessionOwnerMetadata, SESSION_OWNER_KEY } from "../src/conversation/session-owner"
import { consistentOwner, recoveryOwner } from "../src/recovery"
import { ConversationStore, type ConversationState, type KeyValueStorage } from "../src/state"
import { turnByID } from "../src/turns"
import { standaloneSessionJobs, type StandaloneSessionWake } from "./standalone-session-jobs"

export const OBSERVE_RETRY_MS = 2_000

export function unresolvedDispatch(state: ConversationState) {
  const operationID = state.budgetReservation?.reservationID
  if (!operationID || !state.budgetReservation?.dispatched || !state.budgetReservation.date) return
  if (state.phase !== "admitting" || !state.sessionID || !state.turnID || !consistentOwner(state)) return
  return { outcome: "unknown", operationID, action: "reconcile-before-retry" } as const
}

function dispatchFence(state: ConversationState, epoch: unknown) {
  const turn = state.turnID && turnByID(state, state.turnID)
  if (!turn || turn.state !== "dispatched" || turn.cancellation?.requested) return
  return JSON.stringify([epoch, recoveryOwner(state), state.turnBaseline, turn.runtimeGeneration, turn.revision, turn.digest,
    state.closedTurn, state.turnCompletion, state.blocked])
}

async function currentWakeState(tx: KeyValueStorage, due: StandaloneSessionWake) {
  if (!await standaloneSessionJobs(tx).current(due)) return
  if (!isEmbeddedSessionOwnerMetadata(SESSION_OWNER_KEY, await tx.get(SESSION_OWNER_KEY))) return
  if (await tx.get("lifecycleJobsSealed")) return
  const state = await new ConversationStore(tx).recoveryState()
  if (state.lifecycleJobsSealed) return
  return state
}

/** A blocked drain may return without scheduling anything. Give only the
 * original, still-queued head a fallback; domain retries own their own token. */
export async function retryAdmission(
  storage: ConversationTransactionStorage, due: StandaloneSessionWake, drain: () => Promise<boolean>,
) {
  if (due.kind !== "admission:retry" || due.time > Date.now()) return false
  const claim = await storage.transaction(async tx => {
    const state = await currentWakeState(tx, due)
    if (!state) return false
    const head = state.queue?.[0]
    if (!head || head.id !== due.payload.queueID) return standaloneSessionJobs(tx).acknowledge(due.kind, due.token)
    return { turnID: head.turnID, epoch: await tx.get("conversationJobEpoch") }
  })
  if (typeof claim === "boolean") return claim
  if (await drain()) return true
  return storage.transaction(async tx => {
    const state = await currentWakeState(tx, due)
    if (!state || claim.epoch !== await tx.get("conversationJobEpoch")) return false
    const jobs = standaloneSessionJobs(tx)
    const head = state.queue?.[0]
    if (!head || head.id !== due.payload.queueID || head.turnID !== claim.turnID) {
      return jobs.acknowledge(due.kind, due.token)
    }
    const retryAt = Math.max(Date.now() + 5_000, head.nextAttemptAt ?? 0)
    await jobs.schedule("admission:retry", retryAt, due.payload)
    return false
  })
}

async function currentObservation(tx: KeyValueStorage, due: StandaloneSessionWake) {
  const state = await currentWakeState(tx, due)
  if (!state) return
  const owner = {
    sessionID: state.sessionID,
    reservationID: state.budgetReservation?.reservationID,
    reservationDate: state.budgetReservation?.date,
  }
  if (!sameConversationJobOwner(due.payload, owner)) return "superseded"
  return state
}

async function inspect(tx: KeyValueStorage, due: StandaloneSessionWake) {
  const state = await currentObservation(tx, due)
  if (!state) return "stale"
  if (state === "superseded") {
    await standaloneSessionJobs(tx).acknowledge(due.kind, due.token)
    return "stale"
  }
  const dispatch = unresolvedDispatch(state)
  if (!dispatch) return "observe"
  const fence = dispatchFence(state, await tx.get("conversationJobEpoch"))
  if (fence && state.sessionID) return { fence, sessionID: state.sessionID, baseline: state.turnBaseline, ...dispatch }
  return "stale"
}

function message(value: unknown): value is { type: string; id: string; sessionID?: string } {
  return typeof value === "object" && value !== null && "type" in value && "id" in value &&
    typeof value.type === "string" && typeof value.id === "string"
}

// A session-scoped context is evidence only for the exact user message after
// the saved baseline. Never attribute another prompt's assistant reply to it.
function accepted(messages: unknown[], sessionID: string, operationID: string, baseline?: string) {
  let pastBaseline = !baseline
  let found = false
  for (const item of messages) {
    if (!message(item)) return false
    if (item.sessionID !== undefined && item.sessionID !== sessionID) return false
    if (!pastBaseline) {
      pastBaseline = item.type === "assistant" && item.id === baseline
    } else if (item.type === "user") {
      if (found || item.id !== `msg_${operationID}`) return false
      found = true
    }
  }
  return found
}

type ReadContext = (sessionID: string, signal: AbortSignal) => Promise<unknown[]>

async function lookup(read: ReadContext, sessionID: string, signal: AbortSignal) {
  const timeout = AbortSignal.any([signal, AbortSignal.timeout(5_000)])
  let stop: () => void = () => {}
  const cancelled = new Promise<undefined>(resolve => { stop = () => resolve(undefined) })
  timeout.addEventListener("abort", stop, { once: true })
  try {
    if (timeout.aborted) return
    return await Promise.race([read(sessionID, timeout), cancelled])
  } catch {
    return undefined
  } finally {
    timeout.removeEventListener("abort", stop)
  }
}

/** No transaction spans the external read. The second snapshot owns both
 * the durable receipt transition and the next observation, or neither. */
export async function prepareObservation(
  storage: ConversationTransactionStorage, due: StandaloneSessionWake, read: ReadContext, signal: AbortSignal,
) {
  if (due.kind !== "turn:observe" || due.time > Date.now() || signal.aborted) return "stale"
  const claim = await storage.transaction(tx => inspect(tx, due))
  if (typeof claim === "string") return claim
  const messages = await lookup(read, claim.sessionID, signal)
  const confirmed = Array.isArray(messages) && accepted(messages, claim.sessionID, claim.operationID, claim.baseline)
  if (signal.aborted) return "stale"
  return storage.transaction(async tx => {
    const state = await currentObservation(tx, due)
    if (!state || state === "superseded" || !state.turnID) return "stale"
    if (claim.fence !== dispatchFence(state, await tx.get("conversationJobEpoch")) || signal.aborted) return "stale"
    if (confirmed) {
      const store = new ConversationStore(tx)
      await store.patch({ phase: "running", lastReply: undefined, lastSlackReply: undefined,
        closedTurn: undefined, turnCompletion: undefined, turnRetry: undefined, blocked: undefined })
      await store.transitionTurn(state.turnID, { state: "running" })
    }
    await standaloneSessionJobs(tx).observe(Date.now() + OBSERVE_RETRY_MS, {
      ...due.payload, reason: confirmed ? "dispatch-reconciled" : "dispatch-outcome-unknown",
    })
    return confirmed ? "reconciled" : "unknown"
  })
}
