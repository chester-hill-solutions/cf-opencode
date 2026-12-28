import { observePermissions } from "./conversation/permission-dispatch"
import { controlConflict } from "./conversation/control-receipts"
import { writeState, archivedTurn, collectExpired, TURN_REPLY_PREFIX, TURN_WORK_ORDER_PREFIX } from "./turn-receipts"
import { withRepositorySettlement } from "./provider-channel/repository-turn"
import { abandonTransition } from "./recovery"
/**
 * Per-conversation state, stored in the Durable Object's SQLite-backed storage.
 * Transport-neutral: Slack targets and HTTP/SSE consumers share it.
 */

import {
  parseWorkspaceRepositoryBinding,
  parseWorkspaceRepositoryImportIdentity,
  parseWorkspaceRepositoryReceipt,
  parseWorkspaceRepositorySelection,
  WorkspaceRepositoryConflictError,
  type WorkspaceRepositoryBinding,
  type WorkspaceRepositoryImportIdentity,
  type WorkspaceRepositorySelection,
} from "./workspace-repository"

import { parseWorkspaceControlEvent, workspaceControlEventKey, type WorkspaceControlEvent } from "./workspace-profile"
import { protectedPatch, storedConversation } from "./blood/state-read.js"
import { clearRequest, rememberBatch, reuseNotification, syncSnapshot, updateNotification } from "./blood/state-permissions.js"
import { freshWorkspaceRepositoryState, repositoryAcknowledgement, repositorySelection } from "./blood/state-repository.js"
import { defaultDepth, freshActivity, queueInsertion, validActivityTime, claimedHead, eligibleTurn, failurePhase, idleAfterRemoval, ownsHead, recordFailure, settleCancellation, settlement } from "./blood/state-queue.js"
import { holdDecision, reuseHold } from "./blood/state-holds.js"
import { archiveCandidate, commandCode, eventPolicy, latestReply, validEventID } from "./blood/state-events.js"
import { benignTombstone, claimedHistory, hasBenignSlackControlHistory, purgeTombstones } from "./state-events.js"
export { hasBenignSlackControlHistory, isBenignSlackControlTombstones } from "./state-events.js"
import type { WorkOrder } from "./work-order"
import { deleteDelegationRecord, readDelegationRecord, type DelegationRecord } from "./delegation-ledger"
import type { WorkspaceRevisionBlock } from "./workspace-revision"
import { abandonedTurn, admitTurn, existingTurnKey, blockedQueuedRevision, cancelWaitingTurns, dispatchConversationTurn, transitionedTurn, turnByID, turnOutput, waitingTarget, withoutQueueEntry, type DispatchTurnOptions, type TurnBeginResult, type TurnFailureReason, type TurnRecord } from "./turns"

import {
  canTransition,
  type BenignSlackControlCommand,
  type BudgetReservation,
  type ConversationPhase,
  type ConversationState,
  type OperatorReconciliationMarker,
  type SlackTarget,
  type Transport,
  type PermissionNotification,
  type QueueEnqueueResult,
  type QueuedMessage,
} from "./conversation-state"
export * from "./conversation-state"


export interface StoredEventEntry {
  seq: number
  event: import("./events").ConversationEvent
}

export interface KeyValueStorage {
  get<T>(key: string): Promise<T | undefined>
  put(key: string, value: unknown): Promise<void>
  delete(key: string): Promise<boolean>
}

export type WorkspaceRepositorySelectionResult = {
  kind: "selected" | "existing" | "conflict" | "busy"
  binding?: WorkspaceRepositoryBinding
}

export { TURN_REPLY_PREFIX } from "./turn-receipts"

function blocksEvent(ts: unknown, now: number, strict: boolean) {
  if (typeof ts !== "number" || !Number.isFinite(ts) || ts < 0 || ts > now) return strict
  return eventPolicy.blocked(now, ts)
}

function phaseAction(state: ConversationState, to: ConversationPhase) {
  const from = state.phase ?? "idle"
  return eventPolicy.advance(from === to, () => canTransition(from, to))
}

export class ConversationStore {
  /**
   * Serializes every read-modify-write cycle within this Durable Object. A
   * Durable Object is single-threaded but `await` yields, so two requests can
   * interleave between `get` and `put` unless mutations are queued here.
   */
  private tail: Promise<unknown> = Promise.resolve()

  constructor(private readonly storage: KeyValueStorage) {}

  private serial<T>(task: () => Promise<T>): Promise<T> {
    const run = this.tail.then(task, task)
    this.tail = run.then(
      () => undefined,
      () => undefined,
    )
    return run
  }

  /**
   * Read the state, filling fields that older records may not have written.
   * Never hand a caller a state with a missing `seen` or `pending` field.
   */
  private async read(): Promise<ConversationState> {
    const state = await this.storage.get<ConversationState>("state")
    // A pre-queue singleton is no longer eligible for admission.
    return storedConversation(state && !Array.isArray(state.queue) ? { ...state, queue: [] } : state)
  }

  /**
   * Apply a mutation to the latest state as one serialized step. `task` gets the
   * current state and returns the state to persist (omit `next` to leave storage
   * untouched) plus the caller's result.
   */
  private transact<T>(
    task: (state: ConversationState) => { next?: ConversationState; result: T; prune?: boolean },
  ): Promise<T> {
    return this.serial(async () => {
      const state = await this.read()
      const { next, result, prune } = task(state)
      if (next) await writeState(this.storage, state, next, { prune })
      return result
    })
  }

  /** Read the latest state. Reads may interleave; mutations are serialized. */
  async get(): Promise<ConversationState> {
    return withRepositorySettlement(this.storage, await this.read())
  }

  /** First selection wins; an identical retry remains idempotent even after admission. */
  async selectWorkspaceRepository(selection: WorkspaceRepositorySelection, bindingID: string): Promise<WorkspaceRepositorySelectionResult> {
    const canonical = parseWorkspaceRepositorySelection(selection)
    const candidate = parseWorkspaceRepositoryBinding({ ...canonical, schemaVersion: 1, bindingID, status: "pending", baseCommit: null })
    return this.transact<WorkspaceRepositorySelectionResult>(state => repositorySelection(state, canonical, candidate))
  }

  /** Only a matching materialization receipt can resolve the original immutable base. */
  async acknowledgeWorkspaceRepository(value: unknown): Promise<boolean> {
    let receipt: ReturnType<typeof parseWorkspaceRepositoryReceipt>
    try { receipt = parseWorkspaceRepositoryReceipt(value) }
    catch { return false }
    return this.transact(state => repositoryAcknowledgement(state, receipt))
  }

  /** Persist the bound selection and verified Stow root in one state write. */
  async acknowledgeWorkspaceRepositoryImport(value: unknown, identityValue: unknown): Promise<boolean> {
    let receipt: ReturnType<typeof parseWorkspaceRepositoryReceipt>
    let identity: WorkspaceRepositoryImportIdentity
    try {
      receipt = parseWorkspaceRepositoryReceipt(value)
      identity = parseWorkspaceRepositoryImportIdentity(identityValue)
    } catch { return false }
    return this.transact(state => repositoryAcknowledgement(state, receipt, identity))
  }

  /** Claim an event for processing; false when it was already claimed. */
  async claimEvent(eventID: string, benignControl?: BenignSlackControlCommand): Promise<boolean> {
    return this.serial(async () => {
      // Workspace controls can destroy resettable state. Their intake identity
      // therefore survives reset, including failures before a discard POST.
      const command = commandCode(benignControl)
      if (eventPolicy.workspace(command)) {
        const key = workspaceControlEventKey(eventID), prior = await this.storage.get(key)
        if (eventPolicy.replay(command, prior !== undefined, () => parseWorkspaceControlEvent(prior).eventID === eventID)) return false
        await this.storage.put(key, { schemaVersion: 1, eventID, at: Date.now() } satisfies WorkspaceControlEvent)
      }
      if (await this.isTombstoned(eventID)) return false
      const state = await this.read()
      const claim = eventPolicy.claim(state.seen.includes(eventID), command, () =>
        validEventID(eventID) && (hasBenignSlackControlHistory(state) || freshWorkspaceRepositoryState(state)))
      if (claim === 0) return false
      const slackControlHistory = claimedHistory(state, eventID, claim === 3 ? benignControl : undefined)
      await this.storage.put("state", { ...state, seen: [...state.seen, eventID].slice(-eventPolicy.window), slackControlHistory })
      return true
    })
  }

  /** Persist a tombstone so an event id stays blocked beyond the seen window. */
  async markTombstone(eventID: string, benignControl?: BenignSlackControlCommand): Promise<void> {
    await this.serial(async () => {
      const now = Date.now()
      const date = new Date(now).toISOString().slice(0, 10)
      const key = `tombstones:${date}`
      const store = (await this.storage.get<Record<string, unknown>>(key)) ?? {}
      const control = benignControl ? commandCode(benignControl) || -1 : 0
      const unproven = Boolean(control) && Object.hasOwn(store, eventID) && !benignTombstone(store[eventID])
      const mark = eventPolicy.mark(control, unproven)
      if (mark) store[eventID] = mark === 2
        ? { schemaVersion: 1, kind: "benign_slack_control", at: now, command: benignControl } : now
      purgeTombstones(store, control, now)
      await this.storage.put(key, store)
    })
  }

  /** Check whether an event id is blocked by a persistent tombstone. */
  async isTombstoned(eventID: string, strict = false): Promise<boolean> {
    const now = Date.now()
    const today = new Date(now)
    const dates = [today, new Date(now - 24 * 60 * 60 * 1000)]
    for (const date of dates) {
      const store = await this.storage.get<Record<string, unknown>>(`tombstones:${date.toISOString().slice(0, 10)}`)
      const value = store?.[eventID]
      const ts = benignTombstone(value) ? value.at : value
      if (store && Object.hasOwn(store, eventID) && blocksEvent(ts, now, strict)) return true
    }
    return false
  }

  /** Release a claim after a failed admission so a redelivery can be processed. */
  async releaseEvent(eventID: string): Promise<void> {
    await this.transact((state) => ({
      next: { ...state, seen: state.seen.filter((id) => id !== eventID) },
      result: undefined,
    }))
  }

  /** Move the lifecycle forward; an invalid transition is ignored, not thrown. */
  async advance(to: ConversationPhase): Promise<boolean> {
    return this.transact((state) => {
      const action = phaseAction(state, to)
      if (action !== 2) return { result: action === 1 }
      return { next: { ...state, phase: to }, result: true }
    })
  }

  /** Merge fields into the latest state instead of writing a stale snapshot. */
  async patch(patch: Partial<ConversationState>, guard?: (current: Readonly<ConversationState>) => boolean): Promise<ConversationState> {
    if (protectedPatch(patch)) throw new WorkspaceRepositoryConflictError()
    return this.transact((state) => {
      if (guard && !guard(state)) throw new Error("Conversation state changed before patch")
      const next = { ...state, ...patch }
      return { next, result: next }
    })
  }

  /**
   * Persist a proposal before contacting Settings. Retries reuse the current
   * ID, while a possibly dispatched reservation is never replaced.
   */
  async ensureBudgetReservation(proposedID: string, queueID?: string): Promise<BudgetReservation> {
    return this.transact((state) => {
      if (queueID !== undefined && state.queue?.[0]?.id !== queueID) throw new Error("queued admission withdrawn")
      if (reuseHold(state)) return { result: state.budgetReservation }
      const reservation = { reservationID: proposedID, dispatched: false, queueID }
      return { next: { ...state, budgetReservation: reservation }, result: reservation }
    })
  }

  /** Attach Settings' origin day without replacing another or dispatched hold. */
  async setBudgetReservationDate(reservationID: string, date: string, queueID?: string): Promise<boolean> {
    return this.transact((state) => {
      const decision = holdDecision("date", state, { reservationID, date })
      const reservation = state.budgetReservation
      if (!decision.result || !reservation) return { result: false }
      // A late grant may date its own withdrawn proposal for release only.
      if (reservation.cancelled && (!queueID || reservation.queueID !== queueID || reservation.date)) return { result: false }
      if (reservation.date === date && reservation.queueID === queueID) return { result: true }
      return {
        next: { ...state, budgetReservation: { ...reservation, date, queueID } },
        result: true,
      }
    })
  }

  /** Mark the matching durable hold as potentially dispatched before sending. */
  async markBudgetReservationDispatched(
    reservationID: string,
    date: string,
    turnBaseline: string | undefined,
    options: DispatchTurnOptions = {},
  ): Promise<boolean> {
    return this.transact((state) => {
      const decision = holdDecision("dispatch", state, { reservationID, date }, options)
      if (!decision.write) return decision
      if (decision.write.cancelled) return { result: false }
      return { next: dispatchConversationTurn(state, decision.write, turnBaseline, options), result: true, prune: Boolean(options.turn) }
    })
  }

  /** Capture and compare the same unprojected cancellation evidence at commit. */
  recoveryState(): Promise<ConversationState> { return this.read() }
  commitAbandon(expectedOwner: string): Promise<boolean> {
    return this.transact(state => abandonTransition(state, expectedOwner))
  }

  /** Clear only the same reference after an acknowledged Settings release. */
  async clearBudgetReservation(reservationID: string, date: string): Promise<boolean> {
    return this.transact((state) => {
      if (!holdDecision("release", state, { reservationID, date }).result) return { result: false }
      return { next: { ...state, budgetReservation: undefined }, result: true }
    })
  }

  /** Compare-and-clear a dispatched hold only after its central receipt is acknowledged. */
  async clearOperatorReconciledReservation(input: {
    sessionID: string
    reservationID: string
    date: string
    marker: OperatorReconciliationMarker
  }): Promise<boolean> {
    return this.transact((state) => {
      if (!holdDecision("reconcile", state, input).result) return { result: false }
      return {
        next: {
          ...state,
          phase: "idle",
          budgetReservation: undefined,
          settlementError: undefined,
          operatorReconciliation: input.marker,
        },
        result: true,
      }
    })
  }

  /** Forget a proposal only after Settings definitively denied creation. */
  async clearDeniedBudgetProposal(reservationID: string): Promise<boolean> {
    return this.transact((state) => {
      if (!holdDecision("deny", state, { reservationID }).result) return { result: false }
      return { next: { ...state, budgetReservation: undefined }, result: true }
    })
  }

  /** Clear only the exact captured proposal, and only while dispatch is disproven. */
  async clearUndispatchedBudgetProposal(captured: BudgetReservation): Promise<boolean> {
    return this.transact((state) => {
      if (!holdDecision("cancel", state, captured).result) return { result: false }
      return {
        next: {
          ...state,
          budgetReservation: undefined,
          ...(state.phase === "admitting" ? { phase: "idle" as const } : {}),
        },
        result: true,
      }
    })
  }

  /** Increment one numeric counter atomically and return the new value. */
  async increment(field: "containerStarts", by = 1): Promise<number> {
    return this.transact((state) => {
      const value = (state[field] ?? 0) + by
      return { next: { ...state, [field]: value }, result: value }
    })
  }

  /** Append one FIFO entry atomically, or replace the waiting queue explicitly. */
  async enqueue(entry: QueuedMessage, limit = defaultDepth, replace = false): Promise<QueueEnqueueResult> {
    return this.transact<QueueEnqueueResult>((state) => {
      const currentQueue = state.queue ?? []
      const depth = currentQueue.length
      const plan = queueInsertion(state, replace, depth, limit)
      if (plan.refusal) return { result: { kind: plan.refusal, depth, limit } }
      const { phase } = plan
      if (plan.replace) {
        return { next: { ...state, ...cancelWaitingTurns(state), queue: [entry], phase }, result: { kind: "enqueued", id: entry.id, position: 1, depth: 1, limit } }
      }
      const queue = [...currentQueue, entry]
      return { next: { ...state, queue, phase }, result: { kind: "enqueued", id: entry.id, position: queue.length, depth: queue.length, limit } }
    })
  }

  async lookupTurnKey(key: string, digest: string) {
    const state = await this.get()
    const now = Date.now()
    return existingTurnKey(state, key, digest, now) ?? archivedTurn(this.storage, key, digest, now)
  }

  /** Record one accepted turn; key, record and retention share one write. */
  async beginTurn(turn: TurnRecord, options: { key?: string; active?: boolean; workOrder?: WorkOrder; delegation?: DelegationRecord } = {}): Promise<TurnBeginResult> {
    const order = options.workOrder
    const entry: TurnRecord = order ? { ...turn, hasWorkOrder: true } : turn
    return this.serial(async () => {
      const state = await this.read()
      const now = Date.now()
      const { next, result } = admitTurn(state, entry, { ...options, now })
      if (!next) return result
      if (options.key) {
        const prior = await archivedTurn(this.storage, options.key, turn.digest, now) ??
          await controlConflict(this.storage, options.key, now)
        if (prior) return prior
        await collectExpired(this.storage, now)
      }
      await writeState(this.storage, state, next, { workOrder: order ? { turnID: turn.id, order } : undefined, delegation: options.delegation, prune: true })
      return result
    })
  }

  async abandonTurn(id: string, key?: string): Promise<boolean> {
    const removed = await this.transact((state) => {
      const next = abandonedTurn(state, id, key)
      return next ? { next, result: true } : { result: false }
    })
    if (!removed) return false
    const record = await readDelegationRecord(this.storage, id)
    if (record) await deleteDelegationRecord(this.storage, record)
    return true
  }

  async transitionTurn(
    id: string,
    patch: Partial<Omit<TurnRecord, "id" | "acceptedAt" | "digest" | "delivery">>,
  ): Promise<TurnRecord | undefined> {
    return this.transact((state) => {
      const moved = transitionedTurn(state, id, patch)
      return moved ? { next: moved.next, result: moved.turn } : { result: undefined }
    })
  }

  /** Keep only monotonic tool progress observed for the currently running turn/session. */
  async observeToolActivity(turnID: string, sessionID: string, observedAt: number): Promise<boolean> {
    if (!validActivityTime(observedAt)) return false
    return this.transact((state) => {
      if (!freshActivity(state, turnID, sessionID, observedAt)) return { result: false }
      const moved = transitionedTurn(state, turnID, { lastToolActivityAt: observedAt })
      return moved ? { next: moved.next, result: true } : { result: false }
    })
  }

  async getTurn(id: string): Promise<TurnRecord | undefined> { return turnByID(await this.get(), id) }

  async turnWorkOrder(turn: TurnRecord): Promise<WorkOrder | undefined> {
    return turn.hasWorkOrder ? this.storage.get<WorkOrder>(TURN_WORK_ORDER_PREFIX + turn.id) : undefined
  }

  /** Remove a waiting item and record cancellation in one serialized write. */
  async cancelQueuedTurn(id: string): Promise<"removed" | "removed_head" | "not_queued"> {
    const delegation = await readDelegationRecord(this.storage, id)
    return this.transact((state) => {
      const target = waitingTarget(state, id)
      if (!target?.without || (target.claimed && !delegation)) return { result: "not_queued" }
      const { turn, index, claimed, without } = target
      const moved = transitionedTurn(without, id, {
        reservationID: claimed ? without.budgetReservation?.reservationID : turn.reservationID,
        state: "cancelled",
        finishedAt: Date.now(),
        cancellation: { requested: true, observedStop: false, settled: true },
      })
      if (!moved) return { result: "not_queued" }
      return { next: moved.next, result: index === 0 ? "removed_head" : "removed" }
    })
  }

  /** A rejected revision owns exactly the queue head it claimed for admission. */
  async blockQueuedRevision(queueID: string, code: WorkspaceRevisionBlock): Promise<boolean> {
    return this.transact((state) => {
      const next = blockedQueuedRevision(state, queueID, code)
      return next ? { next, result: true } : { result: false }
    })
  }

  async markTurnStopRequested(id: string | undefined): Promise<boolean> {
    if (!id) return false
    return this.transact((state) => {
      if (!eligibleTurn("request", state, id)) return { result: false }
      const moved = transitionedTurn(state, id, { cancellation: { requested: true, observedStop: false, settled: false, requestedAt: Date.now() } })
      return moved ? { next: moved.next, result: true } : { result: false }
    })
  }

  /** Serialized state transition for feature-owned retry-state helpers. */
  update<T>(task: (state: ConversationState) => { next?: ConversationState; result: T; prune?: boolean }): Promise<T> {
    return this.transact(task)
  }

  async observeTurnStop(id: string): Promise<void> {
    await this.transact((state) => {
      const cancellation = eligibleTurn("observe", state, id)?.cancellation
      if (!cancellation) return { result: undefined }
      const moved = transitionedTurn(state, id, {
        cancellation: { ...cancellation, observedStop: true, verified: true, observedAt: Date.now() },
      })
      return { next: moved?.next, result: undefined }
    })
  }

  async settleTurnRecord(id: string, failed: boolean, failureReason?: TurnFailureReason): Promise<void> {
    await this.transact((state) => {
      const turn = eligibleTurn("settle", state, id)
      if (!turn) return { result: undefined }
      const cancellation = turn.cancellation
      const outcome = settlement(cancellation, failed)
      const moved = transitionedTurn(state, id, {
        state: outcome,
        ...(outcome === "failed" && failureReason ? { failureReason } : {}),
        finishedAt: Date.now(),
        ...settleCancellation(cancellation),
      })
      return { next: moved?.next, result: undefined }
    })
  }
  async updateQueueHead(id: string, updates: Partial<QueuedMessage>, retryPhase?: "queued"): Promise<boolean> {
    return this.transact((state) => {
      const currentQueue = state.queue ?? []
      if (!ownsHead(currentQueue, id)) return { result: false }
      const queue = [{ ...currentQueue[0], ...updates, id }, ...currentQueue.slice(1)]
      const next = { ...state, queue }
      if (retryPhase && phaseAction(state, retryPhase) === 2) next.phase = retryPhase
      // Only the head that still owns this retry may publish the quota block.
      if (!retryPhase || !updates.blocked) return { next, result: true }
      const turnID = currentQueue[0]?.turnID
      next.blocked = updates.blocked
      const moved = turnID && transitionedTurn(next, turnID, { blocked: updates.blocked })
      return { next: moved ? moved.next : next, result: true }
    })
  }

  async removeQueueHead(id: string): Promise<boolean> {
    return this.transact((state) => !ownsHead(state.queue ?? [], id)
      ? { result: false }
      : { next: { ...state, queue: (state.queue ?? []).slice(1), ...(idleAfterRemoval(state) ? { phase: "idle" as const } : {}) }, result: true })
  }

  /** Keep the idempotency receipt when a claimed head exhausts its startup retries. */
  async failQueueHead(id: string, error: string, reason: import("./turns").AdmissionFailure): Promise<boolean> {
    return this.transact((state) => {
      const head = state.queue?.[0]
      if (!claimedHead(state, head, id)) return { result: false }
      const next: ConversationState = { ...withoutQueueEntry(state, 0),
        phase: failurePhase(state), lastTurnError: error }
      const moved = recordFailure(head) ? transitionedTurn(next, head.turnID, {
        state: "failed", finishedAt: Date.now(), admissionFailure: reason,
      }) : undefined
      return { next: moved?.next ?? next, result: true }
    })
  }

  async clearQueue(): Promise<void> {
    await this.transact((state) => ({ next: { ...state, ...cancelWaitingTurns(state), queue: [] }, result: undefined }))
  }

  async setSession(sessionID: string, transport: Transport, slack?: SlackTarget): Promise<void> {
    await this.transact((state) => ({
      next: {
        ...state,
        sessionID,
        transport,
        ...(slack ? { slack } : {}),
      },
      result: undefined,
    }))
  }

  /**
   * Assign the next SSE sequence and append the event as one serialized step,
   * so concurrent deliveries cannot duplicate an id or reorder the log.
   */
  async appendEvent(event: import("./events").ConversationEvent): Promise<number> {
    return this.serial(async () => {
      const [current, stored] = await Promise.all([
        this.storage.get<number>("seq"), this.storage.get<StoredEventEntry[]>("events"),
      ])
      const seq = (current ?? 0) + 1
      const log = stored ?? []
      log.push({ seq, event })
      const replies = await this.evictedReplies(log.slice(0, -eventPolicy.window))
      // Move replies into storage keyed by turn in the same batch as trimming the log.
      await Promise.all([
        this.storage.put("seq", seq),
        this.storage.put("events", log.slice(-eventPolicy.window)),
        ...[...replies].map(([id, reply]) => this.storage.put(TURN_REPLY_PREFIX + id, reply)),
      ])
      return seq
    })
  }

  private async evictedReplies(entries: StoredEventEntry[]): Promise<Map<string, string>> {
    const replies = new Map<string, string>()
    for (const { event } of entries) {
      if (archiveCandidate(event)) replies.set(event.turnID, event.text)
    }
    if (replies.size) {
      const retained = new Set((await this.read()).turns?.map(turn => turn.id))
      for (const id of replies.keys()) {
        if (eventPolicy.discard(retained.has(id))) replies.delete(id)
      }
    }
    return replies
  }

  /** Read a reply and its live cursor without interleaving a log rollover. */
  async readTurnOutput(id: string, includeWorkOrder = false) {
    return this.serial(async () => {
      const state = await this.get()
      const turn = turnByID(state, id)
      if (!turn) return undefined
      const [events, workOrder] = await Promise.all([this.eventsAfter(0), includeWorkOrder ? this.turnWorkOrder(turn) : undefined])
      const cursor = events.at(-1)?.seq ?? 0
      const latest = latestReply(events, id)
      const text = latest ? latest.text : await this.storage.get(TURN_REPLY_PREFIX + id)
      const reply = typeof text === "string" ? text : undefined
      return { state, turn, reply, cursor, output: turnOutput(turn, text), workOrder }
    })
  }

  async eventsAfter(lastID: number): Promise<StoredEventEntry[]> {
    const log = (await this.storage.get<StoredEventEntry[]>("events")) ?? []
    return log.filter((entry) => entry.seq > lastID)
  }

  async oldestSeq(): Promise<number | undefined> {
    const log = (await this.storage.get<StoredEventEntry[]>("events")) ?? []
    return log[0]?.seq
  }

  async rememberPermission(requestID: string, sessionID: string): Promise<void> {
    await this.rememberPermissions([requestID], sessionID)
  }

  async rememberPermissions(requestIDs: string[], sessionID: string): Promise<void> {
    if (!rememberBatch(requestIDs)) return
    await this.serial(async () => {
      const state = await this.read()
      const added = await observePermissions(this.storage, state, sessionID, requestIDs)
      await writeState(this.storage, state, { ...state, pending: { ...state.pending, ...added } }, {})
    })
  }

  async peekPermission(requestID: string): Promise<string | undefined> {
    return (await this.get()).pending[requestID]
  }

  /** Apply only a successful current-session permission snapshot; prune resolved requests. */
  async syncPermissions(sessionID: string, requestIDs: string[]): Promise<void> {
    await this.serial(async () => {
      const state = await this.read()
      if (state.sessionID !== sessionID) return
      const pending = await observePermissions(this.storage, state, sessionID, requestIDs)
      if (!syncSnapshot(state, sessionID, requestIDs)) return
      const permissionNotifications = Object.fromEntries(requestIDs.map((id) => {
        const saved = state.permissionNotifications?.[id]
        return [id, reuseNotification(state, id, sessionID, saved) ? saved : {
          sessionID, delivered: false, attempts: 0, nextAttemptAt: 0,
        }]
      }))
      await writeState(this.storage, state, { ...state, pending, permissionNotifications }, {})
    })
  }

  /** A late delivery completion must not recreate a resolved/stale authorization. */
  async updatePermissionNotification(
    requestID: string,
    sessionID: string,
    patch: Partial<Omit<PermissionNotification, "sessionID">>,
  ): Promise<boolean> {
    return this.transact((state) => {
      const saved = state.permissionNotifications?.[requestID]
      if (!updateNotification(state, requestID, sessionID, saved)) {
        return { result: false }
      }
      return {
        next: { ...state, permissionNotifications: {
          ...state.permissionNotifications, [requestID]: { ...saved, ...patch },
        } },
        result: true,
      }
    })
  }

  /** Remove a permission only after the decision was recorded. */
  async clearPermission(requestID: string, sessionID?: string): Promise<void> {
    await this.transact((state) => {
      if (!clearRequest(state, requestID, sessionID)) return { result: undefined }
      const pending = { ...state.pending }
      delete pending[requestID]
      const permissionNotifications = { ...state.permissionNotifications }
      delete permissionNotifications[requestID]
      return { next: { ...state, pending, permissionNotifications }, result: undefined }
    })
  }
}
