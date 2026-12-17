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
  sameWorkspaceRepositorySelection,
  WorkspaceRepositoryConflictError,
  type WorkspaceRepositoryBinding,
  type WorkspaceRepositoryImportIdentity,
  type WorkspaceRepositoryReceipt,
  type WorkspaceRepositorySelection,
} from "./workspace-repository"

import { parseWorkspaceControlEvent, workspaceControlEventKey, type WorkspaceControlEvent } from "./workspace-profile"
import type { WorkOrder } from "./work-order"
import type { WorkspaceRevisionBlock } from "./workspace-revision"
import { abandonedTurn, admitTurn, existingTurnKey, blockedQueuedRevision, cancelWaitingTurns, dispatchConversationTurn, hasInterruptionEvidence, hasVerifiedStop, isTerminalTurn, transitionedTurn, turnByID, turnOutput, withoutQueueEntry, type DispatchTurnOptions, type TurnBeginResult, type TurnFailureReason, type TurnRecord } from "./turns"

import {
  benignSlackControlCommand,
  canTransition,
  STATE_METADATA_FIELDS,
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

function plainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value))
}

/** The entire current dedupe window must have trusted, explicit provenance. */
export function hasBenignSlackControlHistory(state: ConversationState): boolean {
  const value: unknown = state.slackControlHistory
  if (!plainRecord(value) || Object.keys(value).sort().join(",") !== "events,kind,schemaVersion" ||
    value.schemaVersion !== 1 || value.kind !== "benign_only" || !Array.isArray(value.events) ||
    value.events.length < 1 || value.events.length > 200 || value.events.length !== state.seen.length) return false
  const ids = new Set<string>()
  return value.events.every((event: unknown, index: number) => {
    if (!plainRecord(event) || Object.keys(event).sort().join(",") !== "command,id" ||
      typeof event.id !== "string" || !event.id || event.id.length > 256 || /[\u0000-\u0020\u007f]/.test(event.id) ||
      event.id !== state.seen[index] || ids.has(event.id) || typeof event.command !== "string" || !benignSlackControlCommand(event.command)) return false
    ids.add(event.id)
    return true
  })
}

function benignTombstone(value: unknown): value is { schemaVersion: 1; kind: "benign_slack_control"; at: number; command: BenignSlackControlCommand } {
  return plainRecord(value) && Object.keys(value).sort().join(",") === "at,command,kind,schemaVersion" &&
    value.schemaVersion === 1 && value.kind === "benign_slack_control" && typeof value.at === "number" &&
    Number.isSafeInteger(value.at) && value.at >= 0 && typeof value.command === "string" && Boolean(benignSlackControlCommand(value.command))
}

/** Only this explicit row shape may bypass the fresh-workspace storage guard. */
export function isBenignSlackControlTombstones(value: unknown, state: ConversationState): boolean {
  return hasBenignSlackControlHistory(state) && plainRecord(value) && Object.entries(value).every(([id, entry]) =>
    id.length > 0 && id.length <= 256 && !/[\u0000-\u0020\u007f]/.test(id) && benignTombstone(entry))
}

function activeToolObservationTurn(state: ConversationState, turnID: string, sessionID: string): TurnRecord | undefined {
  if (state.phase !== "running" || state.turnID !== turnID || state.sessionID !== sessionID) return undefined
  const turn = turnByID(state, turnID)
  if (!turn || turn.sessionID !== sessionID) return undefined
  return turn.state === "running" || turn.state === "dispatched" ? turn : undefined
}

function importAcknowledgementBinding(state: ConversationState, receipt: WorkspaceRepositoryReceipt,
  identity: WorkspaceRepositoryImportIdentity): WorkspaceRepositoryBinding | undefined {
  let binding: WorkspaceRepositoryBinding
  try { binding = parseWorkspaceRepositoryBinding(state.workspaceRepository) }
  catch { return undefined }
  const matchesReceipt = binding.bindingID === receipt.bindingID && sameWorkspaceRepositorySelection(binding, receipt)
  const matchesCommit = binding.status !== "bound" || receipt.baseCommit === binding.baseCommit
  if (!matchesReceipt || !matchesCommit || identity.bindingID !== receipt.bindingID || identity.commit !== receipt.baseCommit) return undefined
  return binding
}

function existingImportIdentity(state: ConversationState, identity: WorkspaceRepositoryImportIdentity): boolean | undefined {
  if (state.workspaceRepositoryImport === undefined) return undefined
  let prior: WorkspaceRepositoryImportIdentity
  try { prior = parseWorkspaceRepositoryImportIdentity(state.workspaceRepositoryImport) }
  catch { return false }
  return JSON.stringify(prior) === JSON.stringify(identity)
}

/** Reject evidence of any previous execution; harmless pre-start preferences may remain. */
function freshWorkspaceRepositoryState(state: ConversationState): boolean {
  const allowed = new Set<string>([
    ...STATE_METADATA_FIELDS,
    "phase", "seen", "pending", "queue", "permissionNotifications", "announcedForms",
    "modelOverride", "transport", "slack", "slackEngaged", "slackControlHistory", "containerStarts",
  ])
  const benignHistory = hasBenignSlackControlHistory(state)
  if (Object.entries(state).some(([key, value]) => value !== undefined && !allowed.has(key))) return false
  return (state.phase === undefined || state.phase === "idle") &&
    (state.seen.length === 0 || benignHistory) && Object.keys(state.pending).length === 0 &&
    (state.queue?.length ?? 0) === 0 && Object.keys(state.permissionNotifications ?? {}).length === 0 &&
    (state.announcedForms?.length ?? 0) === 0 && (state.slackEngaged !== true || benignHistory) &&
    (state.slackControlHistory === undefined || benignHistory) &&
    (state.containerStarts === undefined || state.containerStarts === 0)
}

const SEEN_LIMIT = 200
const EVENT_LIMIT = 200
export { TURN_REPLY_PREFIX } from "./turn-receipts"
/** Dedupe tombstones live this long before an event id may be re-processed. */
const TOMBSTONE_TTL_MS = 24 * 60 * 60 * 1000

function blocksEvent(ts: unknown, now: number, strict: boolean) {
  if (typeof ts !== "number" || !Number.isFinite(ts) || ts < 0 || ts > now) return strict
  return now - ts < TOMBSTONE_TTL_MS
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
    const queue = Array.isArray(state?.queue) ? state.queue : []
    return {
      ...state,
      queue,
      seen: Array.isArray(state?.seen) ? state.seen : [],
      pending: state?.pending && typeof state.pending === "object" ? state.pending : {},
      permissionNotifications: state?.permissionNotifications && typeof state.permissionNotifications === "object"
        ? state.permissionNotifications
        : {},
    }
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
    return this.transact<WorkspaceRepositorySelectionResult>(state => {
      if (state.workspaceRepository !== undefined) {
        let existing: WorkspaceRepositoryBinding
        try { existing = parseWorkspaceRepositoryBinding(state.workspaceRepository) }
        catch { return { result: { kind: "conflict" } } }
        return { result: { kind: sameWorkspaceRepositorySelection(existing, canonical) ? "existing" : "conflict", binding: existing } }
      }
      if (!freshWorkspaceRepositoryState(state)) return { result: { kind: "busy" } }
      return { next: { ...state, workspaceRepository: candidate }, result: { kind: "selected", binding: candidate } }
    })
  }

  /** Only a matching materialization receipt can resolve the original immutable base. */
  async acknowledgeWorkspaceRepository(value: unknown): Promise<boolean> {
    let receipt: ReturnType<typeof parseWorkspaceRepositoryReceipt>
    try { receipt = parseWorkspaceRepositoryReceipt(value) }
    catch { return false }
    return this.transact(state => {
      let binding: WorkspaceRepositoryBinding
      try { binding = parseWorkspaceRepositoryBinding(state.workspaceRepository) }
      catch { return { result: false } }
      if (binding.bindingID !== receipt.bindingID || !sameWorkspaceRepositorySelection(binding, receipt)) return { result: false }
      if (binding.status === "bound") return { result: binding.baseCommit === receipt.baseCommit }
      return { next: { ...state, workspaceRepository: receipt }, result: true }
    })
  }

  /** Persist the bound selection and verified Stow root in one state write. */
  async acknowledgeWorkspaceRepositoryImport(value: unknown, identityValue: unknown): Promise<boolean> {
    let receipt: ReturnType<typeof parseWorkspaceRepositoryReceipt>
    let identity: WorkspaceRepositoryImportIdentity
    try {
      receipt = parseWorkspaceRepositoryReceipt(value)
      identity = parseWorkspaceRepositoryImportIdentity(identityValue)
    } catch { return false }
    return this.transact(state => {
      const binding = importAcknowledgementBinding(state, receipt, identity)
      if (!binding) return { result: false }
      const priorMatches = existingImportIdentity(state, identity)
      if (priorMatches === false) return { result: false }
      if (priorMatches === true && binding.status === "bound" && binding.baseCommit === receipt.baseCommit) return { result: true }
      return {
        next: { ...state, workspaceRepository: receipt, workspaceRepositoryImport: identity },
        result: true,
      }
    })
  }

  /** Claim an event for processing; false when it was already claimed. */
  async claimEvent(eventID: string, benignControl?: BenignSlackControlCommand): Promise<boolean> {
    return this.serial(async () => {
      // Workspace controls can destroy resettable state. Their intake identity
      // therefore survives reset, including failures before a discard POST.
      if (benignControl === "workspace") {
        const key = workspaceControlEventKey(eventID), prior = await this.storage.get(key)
        if (prior !== undefined) {
          if (parseWorkspaceControlEvent(prior).eventID !== eventID) throw new Error("Invalid workspace event identity")
          return false
        }
        await this.storage.put(key, { schemaVersion: 1, eventID, at: Date.now() } satisfies WorkspaceControlEvent)
      }
      if (await this.isTombstoned(eventID)) return false
      const state = await this.read()
      if (state.seen.includes(eventID)) return false
      const proven = benignControl && benignSlackControlCommand(benignControl) && eventID.length > 0 && eventID.length <= 256 &&
        !/[\u0000-\u0020\u007f]/.test(eventID) && (hasBenignSlackControlHistory(state) || freshWorkspaceRepositoryState(state))
      const slackControlHistory: ConversationState["slackControlHistory"] = proven ? {
        schemaVersion: 1, kind: "benign_only",
        events: [...(state.slackControlHistory?.events ?? []), { id: eventID, command: benignControl }].slice(-SEEN_LIMIT),
      } : undefined
      await this.storage.put("state", { ...state, seen: [...state.seen, eventID].slice(-SEEN_LIMIT), slackControlHistory })
      return true
    })
  }

  /** Persist a tombstone so an event id stays blocked beyond the SEEN_LIMIT window. */
  async markTombstone(eventID: string, benignControl?: BenignSlackControlCommand): Promise<void> {
    await this.serial(async () => {
      const now = Date.now()
      const date = new Date(now).toISOString().slice(0, 10)
      const key = `tombstones:${date}`
      const store = (await this.storage.get<Record<string, unknown>>(key)) ?? {}
      const retainUnproven = benignControl && Object.hasOwn(store, eventID) && !benignTombstone(store[eventID])
      if (!retainUnproven) store[eventID] = benignControl && benignSlackControlCommand(benignControl)
        ? { schemaVersion: 1, kind: "benign_slack_control", at: now, command: benignControl } : now
      // Purge tombstones older than the TTL so the map does not grow forever.
      const cutoff = now - TOMBSTONE_TTL_MS
      for (const [id, ts] of Object.entries(store)) {
        // A harmless control must not erase unproven legacy history and thereby
        // make a later repository selection appear fresh.
        if (benignControl && !benignTombstone(ts)) continue
        if (Number(benignTombstone(ts) ? ts.at : ts) <= cutoff) delete store[id]
      }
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
      const from = state.phase ?? "idle"
      if (from === to) return { result: true }
      if (!canTransition(from, to)) return { result: false }
      return { next: { ...state, phase: to }, result: true }
    })
  }

  /** Merge fields into the latest state instead of writing a stale snapshot. */
  async patch(patch: Partial<ConversationState>): Promise<ConversationState> {
    if (Object.hasOwn(patch, "slackControlHistory")) throw new Error("Slack control provenance requires a claimed control event")
    if (Object.hasOwn(patch, "workspaceRepository") || Object.hasOwn(patch, "workspaceRepositoryImport")) throw new WorkspaceRepositoryConflictError()
    return this.transact((state) => {
      const next = { ...state, ...patch }
      return { next, result: next }
    })
  }

  /**
   * Persist a proposal before contacting Settings. Retries reuse the current
   * ID, while a possibly dispatched reservation is never replaced.
   */
  async ensureBudgetReservation(proposedID: string): Promise<BudgetReservation> {
    return this.transact((state) => {
      if (state.budgetReservation) return { result: state.budgetReservation }
      const reservation = { reservationID: proposedID, dispatched: false }
      return { next: { ...state, budgetReservation: reservation }, result: reservation }
    })
  }

  /** Attach Settings' origin day without replacing another or dispatched hold. */
  async setBudgetReservationDate(reservationID: string, date: string): Promise<boolean> {
    return this.transact((state) => {
      const reservation = state.budgetReservation
      if (!reservation || reservation.reservationID !== reservationID || reservation.dispatched !== false) {
        return { result: false }
      }
      if (reservation.date === date) return { result: true }
      return {
        next: { ...state, budgetReservation: { ...reservation, date } },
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
      const reservation = state.budgetReservation
      if (!reservation || reservation.reservationID !== reservationID || reservation.date !== date) {
        return { result: false }
      }
      if (reservation.dispatched) return { result: false }
      if (options.queueID !== undefined && state.queue?.[0]?.id !== options.queueID) return { result: false }
      return { next: dispatchConversationTurn(state, reservation, turnBaseline, options), result: true, prune: Boolean(options.turn) }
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
      const reservation = state.budgetReservation
      if (!reservation || reservation.reservationID !== reservationID || reservation.date !== date) {
        return { result: false }
      }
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
      const reservation = state.budgetReservation
      if (state.sessionID !== input.sessionID || (state.queue?.length ?? 0) > 0 ||
        !reservation || reservation.dispatched !== true ||
        reservation.reservationID !== input.reservationID || reservation.date !== input.date) {
        return { result: false }
      }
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
      const reservation = state.budgetReservation
      if (!reservation || reservation.reservationID !== reservationID || reservation.dispatched !== false) {
        return { result: false }
      }
      return { next: { ...state, budgetReservation: undefined }, result: true }
    })
  }

  /** Clear only the exact captured proposal, and only while dispatch is disproven. */
  async clearUndispatchedBudgetProposal(captured: BudgetReservation): Promise<boolean> {
    return this.transact((state) => {
      const reservation = state.budgetReservation
      if (!reservation || reservation.dispatched !== false || captured.dispatched !== false ||
        reservation.reservationID !== captured.reservationID || reservation.date !== captured.date ||
        (state.queue?.length ?? 0) > 0 || ((state.phase ?? "idle") !== "idle" && state.phase !== "admitting")) {
        return { result: false }
      }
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
  async enqueue(entry: QueuedMessage, limit = 10, replace = false): Promise<QueueEnqueueResult> {
    return this.transact<QueueEnqueueResult>((state) => {
      const currentQueue = state.queue ?? []
      const depth = currentQueue.length
      if (replace && state.phase === "admitting") return { result: { kind: "admission_in_progress", depth, limit } }
      if (replace) {
        const from = state.phase ?? "idle"
        const phase = from === "idle" ? "queued" : state.phase
        return { next: { ...state, ...cancelWaitingTurns(state), queue: [entry], phase }, result: { kind: "enqueued", id: entry.id, position: 1, depth: 1, limit } }
      }
      if (depth >= limit) return { result: { kind: "queue_full", depth, limit } }
      const from = state.phase ?? "idle"
      const phase = from === "idle" ? "queued" : state.phase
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
  async beginTurn(turn: TurnRecord, options: { key?: string; active?: boolean; workOrder?: WorkOrder } = {}): Promise<TurnBeginResult> {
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
      await writeState(this.storage, state, next, { workOrder: order ? { turnID: turn.id, order } : undefined, prune: true })
      return result
    })
  }

  async abandonTurn(id: string, key?: string): Promise<boolean> {
    return this.transact((state) => {
      const next = abandonedTurn(state, id, key)
      return next ? { next, result: true } : { result: false }
    })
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
    if (!Number.isFinite(observedAt) || observedAt <= 0) return false
    return this.transact((state) => {
      const turn = activeToolObservationTurn(state, turnID, sessionID)
      if (!turn) return { result: false }
      const startedAt = Math.max(turn.startedAt ?? 0, state.runStartedAt ?? 0)
      if (observedAt < startedAt || observedAt <= (turn.lastToolActivityAt ?? 0)) return { result: false }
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
    return this.transact((state) => {
      const turn = turnByID(state, id)
      if (turn?.state !== "queued" || !turn.queueID) return { result: "not_queued" }
      const index = (state.queue ?? []).findIndex((entry) => entry.id === turn.queueID && entry.turnID === id)
      if (index < 0 || (index === 0 && state.phase === "admitting")) return { result: "not_queued" }
      // The exact queue entry and its turn were just found in this snapshot.
      const without = withoutQueueEntry(state, index)
      const moved = transitionedTurn(without, id, {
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
      const turn = turnByID(state, id)
      if (state.turnID !== id || !turn || isTerminalTurn(turn.state) || turn.cancellation?.requested) return { result: false }
      const moved = transitionedTurn(state, id, { cancellation: { requested: true, observedStop: false, settled: false, requestedAt: Date.now() } })
      return moved ? { next: moved.next, result: true } : { result: false }
    })
  }

  async observeTurnStop(id: string): Promise<void> {
    await this.transact((state) => {
      const turn = turnByID(state, id)
      if (state.turnID !== id || !turn?.cancellation?.requested || turn.cancellation.verified) return { result: undefined }
      if (!hasInterruptionEvidence(state, turn)) return { result: undefined }
      const moved = transitionedTurn(state, id, {
        cancellation: { ...turn.cancellation, observedStop: true, verified: true, observedAt: Date.now() },
      })
      return { next: moved?.next, result: undefined }
    })
  }

  async settleTurnRecord(id: string, failed: boolean, failureReason?: TurnFailureReason): Promise<void> {
    await this.transact((state) => {
      const turn = turnByID(state, id)
      if (state.turnID !== id || !turn) return { result: undefined }
      const cancellation = turn.cancellation
      const outcome = hasVerifiedStop(turn) ? "cancelled" : failed ? "failed" : "completed"
      const moved = transitionedTurn(state, id, {
        state: outcome,
        ...(outcome === "failed" && failureReason ? { failureReason } : {}),
        finishedAt: Date.now(),
        ...(cancellation?.requested ? { cancellation: { ...cancellation, settled: true } } : {}),
      })
      return { next: moved?.next, result: undefined }
    })
  }
  async updateQueueHead(id: string, updates: Partial<QueuedMessage>): Promise<boolean> {
    return this.transact((state) => {
      const currentQueue = state.queue ?? []
      if (currentQueue[0]?.id !== id) return { result: false }
      const queue = [{ ...currentQueue[0], ...updates, id }, ...currentQueue.slice(1)]
      return { next: { ...state, queue }, result: true }
    })
  }

  async removeQueueHead(id: string): Promise<boolean> {
    return this.transact((state) => (state.queue ?? [])[0]?.id !== id
      ? { result: false }
      : { next: { ...state, queue: (state.queue ?? []).slice(1), ...((state.queue?.length ?? 0) === 1 && state.phase === "queued" ? { phase: "idle" as const } : {}) }, result: true })
  }

  /** Keep the idempotency receipt when a claimed head exhausts its startup retries. */
  async failQueueHead(id: string, error: string, reason: import("./turns").AdmissionFailure): Promise<boolean> {
    return this.transact((state) => {
      const head = state.queue?.[0]
      if (head?.id !== id || state.phase !== "admitting") return { result: false }
      const next: ConversationState = { ...withoutQueueEntry(state, 0),
        phase: state.queue && state.queue.length > 1 ? "queued" : "idle", lastTurnError: error }
      const moved = head.turnID ? transitionedTurn(next, head.turnID, {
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
      const replies = await this.evictedReplies(log.slice(0, -EVENT_LIMIT))
      // Move replies into storage keyed by turn in the same batch as trimming the log.
      await Promise.all([
        this.storage.put("seq", seq),
        this.storage.put("events", log.slice(-EVENT_LIMIT)),
        ...[...replies].map(([id, reply]) => this.storage.put(TURN_REPLY_PREFIX + id, reply)),
      ])
      return seq
    })
  }

  private async evictedReplies(entries: StoredEventEntry[]): Promise<Map<string, string>> {
    const replies = new Map<string, string>()
    for (const { event } of entries) {
      if (event.type === "assistant" && event.turnID) replies.set(event.turnID, event.text)
    }
    if (replies.size) {
      const retained = new Set((await this.read()).turns?.map(turn => turn.id))
      for (const id of replies.keys()) {
        if (!retained.has(id)) replies.delete(id)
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
      const latest = events.reverse().find(({ event }) => event.turnID === id && event.type === "assistant")?.event
      const text = latest?.type === "assistant" ? latest.text : await this.storage.get(TURN_REPLY_PREFIX + id)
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
    if (!requestIDs.length) return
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
      if (requestIDs.length === Object.keys(state.pending).length &&
        requestIDs.length === Object.keys(state.permissionNotifications ?? {}).length &&
        requestIDs.every((id) => state.pending[id] === sessionID && state.permissionNotifications?.[id]?.sessionID === sessionID)) return
      const permissionNotifications = Object.fromEntries(requestIDs.map((id) => {
        const saved = state.permissionNotifications?.[id]
        return [id, state.pending[id] === sessionID && saved?.sessionID === sessionID ? saved : {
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
      if (state.sessionID !== sessionID || state.pending[requestID] !== sessionID || saved?.sessionID !== sessionID) {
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
      if (sessionID && state.pending[requestID] !== sessionID) return { result: undefined }
      if (!state.pending[requestID] && !state.permissionNotifications?.[requestID]) return { result: undefined }
      const pending = { ...state.pending }
      delete pending[requestID]
      const permissionNotifications = { ...state.permissionNotifications }
      delete permissionNotifications[requestID]
      return { next: { ...state, pending, permissionNotifications }, result: undefined }
    })
  }
}
