import { parseConversationKey } from "../src/tenancy"
import type { ScopedProviderCall } from "../src/provider-channel/scoped-provider-call"
import type { ConversationUsage, UsageCutoverLedger } from "../src/conversation/usage"
import { sha256Hex } from "../src/settings-usage-ledger"
import { sameConversationJobOwner } from "../src/conversation/job-descriptors"
import {
  decideDueWake, decideUnknownObservation, DEFAULT_UNKNOWN_OBSERVATION_RETRY_MS,
} from "../src/conversation/dispatcher"
import type { ConversationTransactionStorage } from "../src/conversation/mutation"
import { isEmbeddedSessionOwnerMetadata, SESSION_OWNER_KEY } from "../src/conversation/session-owner"
import { consistentOwner, recoveryOwner } from "../src/recovery"
import { ConversationStore, type ConversationState, type KeyValueStorage } from "../src/state"
import type { TurnCancellationResult } from "../src/conversation/delivery-controls"
import { isTerminalTurn, turnByID, waitingTarget } from "../src/turns"
import { standaloneSessionJobs, type ScopedJobs, type StandaloneSessionWake } from "./standalone-session-jobs"

export const OBSERVE_RETRY_MS = DEFAULT_UNKNOWN_OBSERVATION_RETRY_MS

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

// A conversation-level hold alone cannot identify the waiting turn. Bind the
// original proposal to its queue snapshot before contacting Settings.
const RESERVED_OWNER = "standalone:reserved-owner"

function supportedHead(head: NonNullable<ConversationState["queue"]>[number]) {
  return head.source === "http" && !head.automation && !head.slack && !head.blocked
}

async function reservedOwner(tx: KeyValueStorage, state: ConversationState, retry: StandaloneSessionWake) {
  const head = state.queue?.[0]
  if (!head?.turnID || !supportedHead(head) || !waitingRetryOwner(state, retry.payload.queueID)) return
  const turn = turnByID(state, head.turnID)
  if (!turn || turn.revision || turn.requestedModel) return
  const epoch = await tx.get("conversationJobEpoch")
  return sha256Hex(JSON.stringify([epoch, retry.token, state.sessionID, state.budgetReservation?.reservationID, head, turn]))
}

export class AdmissionStore extends ConversationStore {
  constructor(private readonly ledger: ConversationTransactionStorage) { super(ledger) }

  override ensureBudgetReservation(id: string) {
    return this.ledger.transaction(async tx => {
      const store = new ConversationStore(tx)
      const hold = await store.ensureBudgetReservation(id)
      if (hold.reservationID !== id) return hold
      const state = await store.recoveryState()
      if (!queueClaim(state)) return hold
      const retry = (await standaloneSessionJobs(tx).pending()).find(job => job.kind === "admission:retry")
      const owner = retry && await reservedOwner(tx, state, retry)
      if (owner) await tx.put(RESERVED_OWNER, owner)
      return hold
    })
  }
}

function confirmedLocalHold(hold: NonNullable<ConversationState["budgetReservation"]>) {
  return hold.dispatched === false && !!hold.date && !!hold.reservationID
}

function dueHead(state: ConversationState) {
  const head = state.queue?.[0]
  return head && (head.nextAttemptAt ?? 0) <= Date.now() ? head : undefined
}

// undefined: normal admission. false: an interrupted hold without proof.
// Never pass the second case to the normal drain (it could reserve again).
async function reservedClaim(tx: KeyValueStorage, retry: StandaloneSessionWake) {
  const state = await new ConversationStore(tx).recoveryState()
  const hold = state.budgetReservation
  if (!queueClaim(state) || !hold) return
  const head = dueHead(state)
  if (!confirmedLocalHold(hold) || !head || !state.sessionID) return false
  const owner = await reservedOwner(tx, state, retry)
  if (!owner || owner !== await tx.get(RESERVED_OWNER)) return false
  return { owner, head, sessionID: state.sessionID, hold }
}

type ReservedClaim = Exclude<Awaited<ReturnType<typeof reservedClaim>>, boolean | undefined>

function singleActiveHold(ledger: UsageCutoverLedger) {
  if (ledger.retirement || ledger.legacyRows.length || ledger.blockers.length || ledger.holds.length !== 1) return
  const [hold] = ledger.holds
  if (hold?.kind !== "reservation" || hold.invalidFields || hold.conversationID !== ledger.conversationID) return
  return hold
}

async function confirmedHold(usage: ConversationUsage, claim: ReservedClaim) {
  const ledger = await usage.ledger(claim.hold.reservationID).catch(() => undefined)
  const hold = ledger && singleActiveHold(ledger)
  return !!hold && hold.reservationID === claim.hold.reservationID && hold.date === claim.hold.date
}

async function receiptFence(tx: KeyValueStorage) {
  const state = await new ConversationStore(tx).recoveryState()
  const observation = (await standaloneSessionJobs(tx).pending()).find(job => job.kind === "turn:observe")
  if (!observation || !state.turnID || state.lifecycleJobsSealed) return
  const turn = turnByID(state, state.turnID)
  if (!turn || turn.cancellation?.requested || !unresolvedDispatch(state)) return
  const epoch = await tx.get("conversationJobEpoch")
  return JSON.stringify([epoch, observation.token, state.budgetReservation, state.sessionID, state.turnBaseline,
    state.runStartedAt, state.closedTurn, state.turnCompletion, state.blocked, turn])
}

async function embeddedOwner(tx: KeyValueStorage) {
  return isEmbeddedSessionOwnerMetadata(SESSION_OWNER_KEY, await tx.get(SESSION_OWNER_KEY)) && !await tx.get("lifecycleJobsSealed")
}

function cancellableEntry(state: ConversationState, id: string) {
  const target = waitingTarget(state, id)
  if (!target || target.claimed || state.lifecycleJobsSealed) return
  const entry = state.queue?.[target.index]
  return entry && supportedHead(entry) ? entry : undefined
}

/** Caller holds the admission lock and the activation's fenced transaction.
 * Only a waiting HTTP entry may be removed. No runtime or Settings effect. */
export async function cancelWaiting(tx: KeyValueStorage, id: string): Promise<TurnCancellationResult> {
  if (!await embeddedOwner(tx)) return { ok: false, status: 404, error: "unknown_turn" }
  const store = new ConversationStore(tx)
  const state = await store.recoveryState()
  const turn = turnByID(state, id)
  if (!turn) return { ok: false, status: 404, error: "unknown_turn" }
  if (isTerminalTurn(turn.state)) return { ok: false, status: 409, error: "already_terminal" }
  const entry = cancellableEntry(state, id)
  if (!entry) {
    return { ok: false, status: 409, error: "cannot_target" }
  }
  const removed = await store.cancelQueuedTurn(id)
  if (removed === "not_queued") return { ok: false, status: 409, error: "cannot_target" }
  if (removed === "removed_head") await replaceAdmissionWake(tx, entry.id)
  return { ok: true, queuedCleared: true }
}

async function replaceAdmissionWake(tx: KeyValueStorage, removed: string) {
  const jobs = standaloneSessionJobs(tx)
  const retry = (await jobs.pending()).find(job => job.kind === "admission:retry")
  if (retry && retry.payload.queueID !== removed) throw Error("Admission wake owner changed")
  if (retry) await jobs.cancelQueuedAdmission(retry.token)
  const state = await new ConversationStore(tx).recoveryState()
  const next = state.queue?.[0]
  if (next && state.phase === "queued" && supportedHead(next) && waitingRetryOwner(state, next.id)) {
    await jobs.schedule("admission:retry", Math.max(Date.now(), next.nextAttemptAt ?? 0), { queueID: next.id })
  }
}

function guardedDispatch(storage: ConversationTransactionStorage, retry: StandaloneSessionWake, claim: ReservedClaim) {
  let receipt: string | undefined
  const guarded: ConversationTransactionStorage = {
    ...storage,
    transaction: run => storage.transaction(async tx => {
      const current = await reservedClaim(tx, retry)
      const jobs = standaloneSessionJobs(tx)
      if (!current || current.owner !== claim.owner || !await currentWake(tx, retry)) {
        throw new Error("Reserved queue owner changed")
      }
      const result = await run(tx)
      if (!result) return result
      receipt = await receiptFence(tx)
      if (!receipt) throw new Error("Missing reserved dispatch owner")
      await tx.delete(RESERVED_OWNER)
      const next = (await new ConversationStore(tx).recoveryState()).queue?.[0]
      if (next) await jobs.schedule("admission:retry", Math.max(Date.now(), next.nextAttemptAt ?? 0), { queueID: next.id })
      return result
    }),
  }
  const accepted = () => storage.transaction(async tx => {
    if (!receipt || !claim.head.turnID || !await embeddedOwner(tx) || receipt !== await receiptFence(tx)) return false
    const store = new ConversationStore(tx)
    await store.patch({ phase: "running", lastReply: undefined, lastSlackReply: undefined,
      closedTurn: undefined, turnCompletion: undefined, turnRetry: undefined, blocked: undefined })
    await store.transitionTurn(claim.head.turnID, { state: "running" })
    return true
  })
  return { claim, guarded, accepted, confirmed: (usage: ConversationUsage) => confirmedHold(usage, claim) }
}

function queueClaim(state: ConversationState): boolean {
  if (state.phase !== "admitting" || state.lifecycleJobsSealed) return false
  return state.admissionID === undefined && state.admissionStartedAt === undefined && state.turnID === undefined
}

function waitingRetryOwner(state: ConversationState, queueID: string | undefined): boolean {
  const head = state.queue?.[0]
  if (!head?.turnID || head.id !== queueID) return false
  const turn = turnByID(state, head.turnID)
  return turn?.state === "queued" && turn.queueID === head.id && !turn.cancellation?.requested
}

// Only the opening sweep knows the previous local admission lock has retired.
// Restore the phase atomically with reading the retry; its token and deadline
// still govern dispatch. A dispatched prompt belongs to receipt recovery.
export function startupWakes(storage: ConversationTransactionStorage, enabled: ScopedJobs = []) {
  return storage.transaction(async tx => {
    const pending = await standaloneSessionJobs(tx, enabled).pending()
    const retry = pending.find(wake => wake.kind === "admission:retry")
    if (!retry || !await embeddedOwner(tx)) return pending
    const store = new ConversationStore(tx)
    const state = await store.recoveryState()
    if (!state.budgetReservation && queueClaim(state) && waitingRetryOwner(state, retry.payload.queueID)) await store.advance("queued")
    return pending
  })
}

export async function currentWake(tx: KeyValueStorage, due: StandaloneSessionWake, enabled: ScopedJobs = []) {
  return await embeddedOwner(tx) && standaloneSessionJobs(tx, enabled).current(due)
}

export type ReservedDispatch = ReturnType<typeof guardedDispatch>

/** Capture the queued owner before external reads; the marker and receipt
 * commits each revalidate their own fence inside the ledger transaction. */
export async function prepareReservedDispatch(storage: ConversationTransactionStorage, due: StandaloneSessionWake) {
  const claim = await storage.transaction(tx => reservedClaim(tx, due))
  return claim && guardedDispatch(storage, due, claim)
}

async function currentWakeState(tx: KeyValueStorage, due: StandaloneSessionWake) {
  if (!await currentWake(tx, due)) return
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
    const tokenCurrent = await currentWake(tx, due)
    const state = tokenCurrent ? await new ConversationStore(tx).recoveryState() : undefined
    if (!state || state.lifecycleJobsSealed) return false
    const head = state.queue?.[0]
    if (!head) return standaloneSessionJobs(tx).acknowledge(due.kind, due.token)
    const ownerCurrent = head.id === due.payload.queueID
    const decision = decideDueWake({
      supported: true, now: Date.now(), dueAt: due.time, tokenCurrent, ownerCurrent,
    })
    if (decision === "superseded") return standaloneSessionJobs(tx).acknowledge(due.kind, due.token)
    if (decision !== "run") return false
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

/** Repair only standalone-owned domain work. Never revive an exhausted unknown receipt. */
export async function repairLeaseWakes(tx: KeyValueStorage, state: ConversationState) {
  const jobs = standaloneSessionJobs(tx)
  const pending = await jobs.pending()
  const queued = state.queue?.[0]
  if (queued && supportedHead(queued) && waitingRetryOwner(state, queued.id) && !pending.some(wake => wake.kind === "admission:retry")) {
    await jobs.schedule("admission:retry", queued.nextAttemptAt ?? Date.now(), { queueID: queued.id })
  }
  const owner = repairableObservation(state)
  if (owner && !pending.some(wake => wake.kind === "turn:observe")) await jobs.observe(Date.now(), owner)
}

function repairableObservation(state: ConversationState) {
  if (state.phase !== "running" && state.phase !== "settling") return
  if (!state.budgetReservation?.dispatched || state.closedTurn || state.settlementError) return
  const owner = observationOwner(state)
  return owner.sessionID && owner.reservationID && owner.reservationDate ? owner : undefined
}

function observationOwner(state: ConversationState) {
  return {
    sessionID: state.sessionID,
    reservationID: state.budgetReservation?.reservationID,
    reservationDate: state.budgetReservation?.date,
  }
}

const pollReasons = new Set(["turn-started", "accepted-turn-bookkeeping-recovery", "queued-prompt-dispatched", "dispatch-reconciled"])

export function isObservationPoll(job: StandaloneSessionWake) {
  return job.kind === "turn:observe" && pollReasons.has(job.payload.reason ?? "")
}

function matchesTerminal(state: ConversationState, due: StandaloneSessionWake) {
  if (!state.turnID || state.phase !== "running" || state.turnRetry || !consistentOwner(state)) return false
  if (turnByID(state, state.turnID)?.cancellation?.requested) return false
  const owner = repairableObservation(state)
  return owner && sameConversationJobOwner(due.payload, owner)
}

// The normal sweep retires this superseded admission before the poll.
// An early settlement would otherwise leave it indexed forever.
async function retireAdmission(jobs: ReturnType<typeof standaloneSessionJobs>) {
  const recovery = (await jobs.pending()).find(job => job.kind === "recovery:wake")
  if (recovery?.payload.reason === "inflight-admission-recovery" && recovery.payload.admissionID) {
    await jobs.acknowledge(recovery.kind, recovery.token)
  }
}

/** A live terminal is only a hint. Advance the existing poll, never create
 * work, reconcile an ambiguous prompt, or shorten a domain retry. */
export async function expediteObservation(
  storage: ConversationTransactionStorage, due: StandaloneSessionWake, created: number, signal: AbortSignal,
) {
  if (!isObservationPoll(due) || due.time <= Date.now()) return false
  return storage.transaction(async tx => {
    const state = await currentWakeState(tx, due)
    if (!state || !matchesTerminal(state, due) || signal.aborted) return false
    if (!state.runStartedAt || created < state.runStartedAt) return false
    const jobs = standaloneSessionJobs(tx)
    if (!state.admissionID) await retireAdmission(jobs)
    await jobs.observe(Date.now(), { ...due.payload, reason: "execution-terminal" })
    return true
  })
}

/** Restore the observation intent, never pump a different turn or bypass a pending retry. */
export async function recoverObservation(storage: ConversationTransactionStorage, due: StandaloneSessionWake) {
  if (due.kind !== "recovery:wake" || due.time > Date.now()) return false
  return storage.transaction(async tx => {
    const state = await currentWakeState(tx, due)
    // Undispatched admissions belong to the admission dispatcher.
    if (!state?.budgetReservation?.dispatched) return false
    const jobs = standaloneSessionJobs(tx)
    const owner = observationOwner(state)
    await jobs.acknowledge(due.kind, due.token)
    if (!owner.sessionID || !owner.reservationID || !owner.reservationDate || !sameConversationJobOwner(due.payload, owner)) return false
    const pending = (await jobs.pending()).find(wake => wake.kind === "turn:observe")
    if (pending && sameConversationJobOwner(pending.payload, owner)) return false
    await jobs.observe(Date.now(), { ...owner, reason: "dispatched-turn-recovery" })
    return true
  })
}

async function currentObservation(tx: KeyValueStorage, due: StandaloneSessionWake) {
  const tokenCurrent = await currentWake(tx, due)
  const state = tokenCurrent ? await new ConversationStore(tx).recoveryState() : undefined
  if (!state || state.lifecycleJobsSealed) return
  const ownerCurrent = sameConversationJobOwner(due.payload, observationOwner(state))
  const decision = decideDueWake({
    supported: due.kind === "turn:observe", now: Date.now(), dueAt: due.time, tokenCurrent, ownerCurrent,
  })
  if (decision === "superseded") return "superseded"
  if (decision !== "run") return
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

// Do not let a delayed fallback restart an exhausted receipt loop on reopen.
async function retireRecoveryFallback(jobs: ReturnType<typeof standaloneSessionJobs>, due: StandaloneSessionWake) {
  const recovery = (await jobs.pending()).find(wake => wake.kind === "recovery:wake")
  if (recovery && sameConversationJobOwner(recovery.payload, due.payload)) {
    await jobs.acknowledge(recovery.kind, recovery.token)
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
    const jobs = standaloneSessionJobs(tx)
    if (!confirmed) {
      const decision = decideUnknownObservation({
        attempts: due.payload.unknownRetries ?? 0, now: Date.now(), retryMs: OBSERVE_RETRY_MS,
      })
      if (decision.action === "stop") {
        await jobs.acknowledge(due.kind, due.token)
        await retireRecoveryFallback(jobs, due)
        return "unknown-stop"
      }
      await jobs.observe(decision.at, {
        ...due.payload, reason: "dispatch-outcome-unknown", unknownRetries: decision.attempts,
      })
      return "unknown"
    }
    await jobs.observe(Date.now() + OBSERVE_RETRY_MS, {
      ...due.payload, reason: "dispatch-reconciled", unknownRetries: 0,
    })
    return "reconciled"
  })
}

function activeProviderTurn(state: ConversationState) {
  const turn = state.turnID && turnByID(state, state.turnID)
  return turn && !turn.cancellation?.requested && consistentOwner(state)
}

// Mint only at the original prompt handoff. Reopening a dispatched turn
// permits observation, never another grant for the same operation.
export function providerDispatch(
  conversationID: string, generation: number, live: () => boolean,
  readCurrent: (read: (tx: KeyValueStorage) => Promise<boolean>, active: () => boolean) => Promise<boolean>,
) {
  const principal = parseConversationKey(conversationID)
  let current: ReturnType<typeof bind> | undefined
  function bind(sessionID: string, operationID: string, reservationDate: string, prompt?: string) {
    let consumed = false
    const active = () => live() && current === grant
    const grant = {
      conversationID, sessionID, operationID, reservationDate, generation, active,
      beginPrompt(text: string) {
        if (!active() || consumed || prompt === undefined || text !== prompt) return false
        prompt = undefined
        return true
      },
      async claim(scope: ScopedProviderCall) {
        if (scope.audience !== "provider" || !principal || !active() || consumed || scope.conversationID !== conversationID ||
            scope.operationID !== operationID || scope.revision !== generation ||
            scope.principal.tenantID !== principal.tenantID || scope.principal.agentID !== principal.agentID) return false
        consumed = true
        return readCurrent(async tx => {
          const state = await new ConversationStore(tx).get()
          return Boolean(activeProviderTurn(state) &&
            (state.phase === "running" || state.phase === "admitting") && state.sessionID === sessionID &&
            state.budgetReservation?.dispatched && state.budgetReservation.date === reservationDate &&
            state.budgetReservation.reservationID === operationID &&
            await embeddedOwner(tx))
        }, active)
      },
    }
    return Object.freeze(grant)
  }
  return {
    issued(sessionID: string, operationID: string, date?: string, text?: string) {
      current = date ? bind(sessionID, operationID, date, text) : undefined
    },
    current: () => live() ? current : undefined,
  }
}

export type StandaloneProviderDispatch = NonNullable<ReturnType<ReturnType<typeof providerDispatch>["current"]>>
