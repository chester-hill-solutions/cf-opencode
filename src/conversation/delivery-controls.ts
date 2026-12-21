import { fencePendingApprovals, INTERRUPT_INTENT_KEY } from "./permission-dispatch"
import { recordAcceptedSteering } from "./turn-retry-state"
import { repositoryTurn, sealRepositoryTurn } from "../provider-channel/repository-turn"
import type { ConversationEvent } from "../events"
import { ConversationStore, type ConversationState, type KeyValueStorage, type QueuedMessage, type SlackTarget } from "../state"
import {
  acknowledgeControl, interruptTarget, readControl, reserveControl, sameTurn, validTime,
  type ControlIdentity, type ControlPersistence, type ControlReceipt, type ControlStorage, type ControlTarget,
} from "./control-receipts"
import { isTerminalTurn, newTurn, turnDigest } from "../turns"

export interface DeliveryControlResult {
  ok: boolean
  status: number
  error?: string
  delivery: "steer" | "interrupt"
  outcome?: InterruptOutcome
  queue?: { id: string; position: number; depth: number }
  stopRequested?: boolean
  turnID?: string
  sessionID?: string
  duplicate?: boolean
  replayed?: boolean
  consumed?: null
  observedStop?: null
  settled?: boolean
}

type InterruptOutcome = "acknowledged" | "ambiguous" | "waiting_for_runtime"

export interface ConversationDeliveryControlsOptions {
  storage: DeliveryControlStorage
  store: ConversationStore
  withLock<T>(task: () => Promise<T>): Promise<T>
  unavailable(): Promise<boolean>
  /** Whether an interrupt could reach a running execution right now. */
  runtimeAvailable(): boolean
  admitting(): boolean
  queueLimit: number
  steer(sessionID: string, text: string, messageID?: string): Promise<void>
  interrupt(sessionID: string): Promise<void>
  schedule(): Promise<void>
  /** Remove an admission wake when cancellation empties the queue. */
  cancelAdmission(): Promise<void>
  event(event: ConversationEvent): Promise<void>
}

/** Minimal storage surface shared by the real DO storage and focused tests. */
export type DeliveryControlStorage = ControlStorage

/** One interrupt or cancel request. */
export interface InterruptOptions {
  replaceQueue?: boolean
  requireActive?: boolean
  slack?: SlackTarget
  identity?: ControlIdentity
  turnID?: string
}

/** The turn a stop was prepared against. */
type InterruptTarget = ControlTarget

interface InterruptIntent extends InterruptTarget {
  status: "waiting_for_runtime" | "requested" | "acknowledged" | "ambiguous"
}

export type TurnCancellationResult =
  | { ok: true; queuedCleared: boolean }
  | { ok: false; status: number; error?: string }

type StopPreparation =
  | { ok: false; result: DeliveryControlResult }
  | { ok: true; queueWrite: QueueWrite; receipt?: ControlReceipt }

type QueueWrite =
  | { kind: "queued"; queue: { id: string; position: number; depth: number } }
  | { kind: "full"; depth: number }
  | { kind: "cleared" }
  /** A bare interrupt only targets the active turn. */
  | { kind: "unchanged" }

interface DeliveryJobScheduler {
  schedule(kind: "turn:observe" | "admission:retry", at: number, payload: {
    reservationID?: string
    reservationDate?: string
    sessionID?: string
    queueID?: string
    reason: string
  }): Promise<unknown>
}

/** Re-arm observation and the current FIFO head after a delivery action. */
export async function scheduleDeliveryJobs(
  state: ConversationState,
  scheduler: DeliveryJobScheduler,
  delay: number,
): Promise<void> {
  const soon = Date.now() + delay
  if (isActive(state)) {
    await scheduler.schedule("turn:observe", soon, {
      reservationID: state.budgetReservation?.reservationID,
      reservationDate: state.budgetReservation?.date,
      sessionID: state.sessionID,
      reason: "manual-interrupt",
    })
  }
  const head = state.queue?.[0]
  if (head) await scheduler.schedule("admission:retry", Math.max(soon, head.nextAttemptAt ?? 0), {
    queueID: head.id,
    reason: "manual-follow-up",
  })
}

/** Transport-neutral steer/stop actions with durable ambiguous-outcome fences. */
export class ConversationDeliveryControls {
  constructor(private readonly options: ConversationDeliveryControlsOptions) {}

  /** Read-only for both retry and lookup. Never attach the currently active turn. */
  async lookupControl(identity: ControlIdentity, delivery: "steer" | "interrupt" | "queue"): Promise<DeliveryControlResult | undefined> {
    try {
      const row = await readControl(this.options.storage, identity.key)
      if (row) {
        if (row.delivery !== delivery || row.digest !== identity.digest) {
          return { ...failure(row.delivery, 409, "idempotency_conflict"), turnID: row.target.turnID }
        }
        return { ...controlResult(row, row.status === "acknowledged"), duplicate: true, replayed: true }
      }
      if (delivery !== "queue") return await this.legacyControl(identity, delivery)
    } catch {
      return failure(delivery === "interrupt" ? delivery : "steer", 503, "Control history unavailable. Do not resend. Check with HTTP POST messages/replay using the original request.")
    }
    return undefined
  }

  private async legacyControl(identity: ControlIdentity, delivery: "steer" | "interrupt") {
    const { store } = this.options
    const prior = await store.lookupTurnKey(identity.key, identity.digest)
    if (prior?.kind === "conflict") return { ...failure(delivery, 409, "idempotency_conflict"), turnID: prior.turnID }
    const eventID = "msg:" + identity.key
    const [state, marked] = await Promise.all([store.get(), store.isTombstoned(eventID, true)])
    if (prior || marked || state.seen.includes(eventID) || state.queue?.some(entry => entry.idempotencyKey === identity.key)) {
      return { ...unknownControl(delivery), duplicate: true, replayed: true }
    }
    return undefined
  }

  async steer(text: string, identity?: ControlIdentity): Promise<DeliveryControlResult> {
    const guidance = text.trim()
    if (!guidance) return failure("steer", 400, "steer_text_required")
    return this.options.withLock(async () => {
      const prepared = await this.prepareSteer(identity).catch(() => failure("steer", 503, "conversation_unavailable"))
      if ("ok" in prepared) return prepared
      const { target, receipt } = prepared
      const messageID = `msg_steer_${crypto.randomUUID()}`
      try {
        await this.options.steer(target.sessionID, guidance, messageID)
      } catch {
        if (receipt) return controlResult(receipt, false)
        return { ...failure("steer", 502, "steer outcome is unknown"), outcome: "ambiguous" }
      }
      // Accepted steering owns the next step. Record its durable fence and
      // supersede an unprompted automatic continuation for this turn.
      const steering = target.turnID
        ? await recordAcceptedSteering(this.options.store, {
          turnID: target.turnID, sessionID: target.sessionID, at: Date.now(), messageID,
        }).catch(() => ({ recorded: false, superseded: false }))
        : { recorded: false, superseded: false }
      if (steering.superseded) await this.options.schedule().catch(() => {})
      if (receipt && identity && !await acknowledgeControl(this.options.storage, identity.key, receipt).catch(() => false)) {
        return controlResult(receipt, false)
      }
      await this.options.event({ type: "steered", sessionID: target.sessionID }).catch(() => {})
      return receipt ? controlResult(receipt, true) : {
        ok: true, status: 200, delivery: "steer", outcome: "acknowledged", consumed: null,
      }
    })
  }

  private async prepareSteer(identity?: ControlIdentity) {
    if (identity) {
      const prior = await this.lookupControl(identity, "steer")
      if (prior) return prior
    }
    if (await this.options.unavailable()) return failure("steer", 503, "conversation_unavailable")
    if (this.options.admitting()) return failure("steer", 409, "admission_in_progress")
    const prepare = async (txn?: KeyValueStorage) => {
      const state = await (txn ? new ConversationStore(txn) : this.options.store).get()
      if (state.phase !== "running" || !state.sessionID || state.budgetReservation?.dispatched !== true) {
        return failure("steer", 409, "no_active_turn")
      }
      const target = interruptTarget({ ...state, sessionID: state.sessionID })
      const receipt = identity && await reserveControl(txn ?? this.options.storage, identity, target)
      return { target, receipt }
    }
    return identity ? this.options.storage.transaction(prepare) : prepare()
  }

  async stop(
    followUp?: string,
    options: InterruptOptions = {},
  ): Promise<DeliveryControlResult> {
    const text = followUp?.trim() || undefined
    return this.options.withLock(() => this.stopLocked(text, options))
  }

  async cancel(turnID: string): Promise<TurnCancellationResult> {
    return this.options.withLock(async () => {
      const turn = await this.options.store.getTurn(turnID)
      if (!turn) return { ok: false, status: 404, error: "unknown_turn" }
      if (isTerminalTurn(turn.state)) return { ok: false, status: 409, error: "already_terminal" }
      if (turn.state === "queued") return this.cancelWaitingTurn(turnID)
      const result = await this.stopLocked(undefined, { turnID, requireActive: true })
      return result.ok ? { ok: true, queuedCleared: false } : { ok: false, status: result.status, error: result.error }
    })
  }

  private async cancelWaitingTurn(turnID: string): Promise<TurnCancellationResult> {
    try {
      return await this.options.storage.transaction(async () => {
        const removed = await this.options.store.cancelQueuedTurn(turnID)
        if (removed === "not_queued") return { ok: false, status: 409, error: "cannot_target" }
        if (removed === "removed_head") {
          if ((await this.options.store.get()).queue?.length) await this.options.schedule()
          else await this.options.cancelAdmission()
        }
        return { ok: true, queuedCleared: true }
      })
    } catch {
      return { ok: false, status: 503, error: "conversation_unavailable" }
    }
  }

  /** A stop is either a queue action or an interrupt; both run under the lock. */
  private async stopLocked(text: string | undefined, options: InterruptOptions): Promise<DeliveryControlResult> {
    if (options.identity) {
      const prior = await this.lookupControl(options.identity, "interrupt")
      if (prior) return prior
    }
    const external = await this.unavailableRefusal()
    if (external) return external
    const before = await this.options.store.get()
    const refused = this.phaseRefusal(before, options)
    if (refused) return refused
    if (!isActive(before)) return this.stopQueue(text, options)
    return this.interruptTurn(text, before, options)
  }

  /** Normal turn observation reconnects a running turn before attempting its pending stop. */
  async resumeDeferredStop(): Promise<void> {
    const deferred = await this.options.storage.get<InterruptIntent>(INTERRUPT_INTENT_KEY)
    if (deferred?.status !== "waiting_for_runtime" || !this.options.runtimeAvailable()) return
    await this.options.withLock(async () => {
      if (await this.unavailableRefusal() || !this.options.runtimeAvailable()) return
      // An acknowledgement can be lost after this write. Observation owns the
      // outcome from here, so a recreated controller does not send it again.
      if (await this.claimDeferredStop(deferred)) await this.dispatchInterrupt(deferred)
    })
  }

  private claimDeferredStop(deferred: InterruptIntent): Promise<boolean> {
    return this.options.storage.transaction(async () => {
      const [current, state] = await Promise.all([
        this.options.storage.get<InterruptIntent>(INTERRUPT_INTENT_KEY), this.options.store.get(),
      ])
      if (current?.status !== "waiting_for_runtime" || current.requestedAt !== deferred.requestedAt ||
        !sameTurn(current, deferred) || !matchesLiveTurn(state, current)) return false
      if (state.turns?.some(turn => turn.id === current.turnID && turn.cancellation?.verified === true)) return false
      await this.options.storage.put(INTERRUPT_INTENT_KEY, { ...current, status: "requested" } satisfies InterruptIntent)
      return true
    })
  }

  /** Unavailable authority or an admission in flight cannot be stopped. */
  private async unavailableRefusal(): Promise<DeliveryControlResult | undefined> {
    try {
      if (await this.options.unavailable()) return failure("interrupt", 503, "conversation_unavailable")
    } catch {
      return failure("interrupt", 503, "conversation_unavailable")
    }
    if (this.options.admitting()) return failure("interrupt", 409, "admission_in_progress")
    return undefined
  }

  /** Phases a stop cannot act on, refused before any queue or runtime work. */
  private phaseRefusal(before: ConversationState, options: InterruptOptions): DeliveryControlResult | undefined {
    if (options.turnID && before.turnID !== options.turnID) return failure("interrupt", 409, "cannot_target")
    const phase = before.phase ?? "idle"
    if (phase === "admitting") return failure("interrupt", 409, "admission_in_progress")
    if (options.requireActive && !isActive(before)) return failure("interrupt", 409, "no_active_turn")
    if (!isActive(before) && phase !== "idle" && phase !== "queued") {
      return failure("interrupt", 409, "no_active_turn")
    }
    return undefined
  }

  /** Interrupt the turn this stop was prepared against, behind a durable intent fence. */
  private async interruptTurn(
    text: string | undefined,
    before: ConversationState & { sessionID: string },
    options: InterruptOptions,
  ): Promise<DeliveryControlResult> {
    const target = interruptTarget(before)
    const deferred = !this.options.runtimeAvailable()
    const intent: InterruptIntent = { ...target, status: deferred ? "waiting_for_runtime" : "requested" }
    const preparation = await this.prepareInterrupt(text, options, intent).catch(() => ({
      ok: false as const, result: failure("interrupt", 503, "conversation_unavailable"),
    }))
    if (!preparation.ok) return preparation.result
    const keyed = options.identity && preparation.receipt ? { key: options.identity.key, receipt: preparation.receipt } : undefined
    const outcome = deferred ? "waiting_for_runtime" : await this.dispatchInterrupt(target, keyed)
    if (!deferred) await this.options.schedule().catch(() => {})
    if (keyed) return controlResult(keyed.receipt, outcome === "acknowledged")
    return interruptResponse(outcome, preparation.queueWrite, target.turnID)
  }

  /** Re-read the turn under the storage transaction and record the intent before interrupting. */
  private async prepareInterrupt(
    text: string | undefined,
    options: InterruptOptions,
    target: InterruptIntent,
  ): Promise<StopPreparation> {
    return this.options.storage.transaction(async txn => {
      const store = txn ? new ConversationStore(txn) : this.options.store
      const storage = txn ?? this.options.storage
      const refused = await this.interruptRefusal(target, text, options, store)
      if (refused) return { ok: false, result: refused }
      const queueWrite = text ? await this.writeQueue(text, options, true, store) : { kind: "unchanged" as const }
      if (queueWrite.kind === "full") return { ok: false, result: failure("interrupt", 429, "queue_full") }
      const marked = await store.markTurnStopRequested(target.turnID)
      if (options.turnID && !marked) {
        return { ok: false, result: failure("interrupt", 409, "cannot_target") }
      }
      await fencePendingApprovals(storage, await store.get())
      await this.persistInterrupt(target, storage)
      if (options.identity && queueWrite.kind === "queued") {
        const { status: _status, ...original } = target
        const receipt = await reserveControl(storage, options.identity, original, queueWrite.queue)
        return { ok: true, queueWrite, receipt }
      }
      return { ok: true, queueWrite }
    })
  }

  private async interruptRefusal(target: InterruptIntent, text: string | undefined, options: InterruptOptions, store: ConversationStore) {
    if (!await this.canPrepareStop(target, text, options)) return failure("interrupt", 409, "runtime_unavailable")
    const state = await store.get()
    if (this.options.admitting() || state.phase === "admitting") return failure("interrupt", 409, "admission_in_progress")
    if (!matchesLiveTurn(state, target)) return failure("interrupt", 409, "active turn changed; retry status")
    const existing = await this.options.storage.get<InterruptIntent>(INTERRUPT_INTENT_KEY)
    if (existing && sameTurn(existing, target)) return failure("interrupt", 409, "interrupt_pending")
    return undefined
  }

  private async canPrepareStop(target: InterruptIntent, text: string | undefined, options: InterruptOptions) {
    if (target.status !== "waiting_for_runtime") return true
    if (text) return false
    if (options.turnID) return Boolean(await repositoryTurn(this.options.storage, target))
    return Boolean(target.turnID || target.reservationID || target.runStartedAt !== null)
  }

  private async persistInterrupt(intent: InterruptIntent, storage: ControlPersistence): Promise<void> {
    await sealRepositoryTurn(storage, intent)
    await storage.put(INTERRUPT_INTENT_KEY, intent)
    if (intent.status === "waiting_for_runtime") await this.options.schedule()
  }

  private async dispatchInterrupt(
    target: InterruptTarget, keyed?: { key: string; receipt: ControlReceipt },
  ): Promise<"acknowledged" | "ambiguous"> {
    const outcome = await this.sendInterrupt(target.sessionID)
    const storage = this.options.storage
    const record = (txn: ControlPersistence) => this.recordInterrupt(txn, target, outcome)
    if (keyed && outcome === "acknowledged") {
      const committed = await acknowledgeControl(storage, keyed.key, keyed.receipt, record).catch(() => false)
      return committed ? outcome : "ambiguous"
    }
    await storage.transaction(txn => record(txn ?? storage)).catch(() => {})
    return outcome
  }

  private async sendInterrupt(sessionID: string): Promise<"acknowledged" | "ambiguous"> {
    try {
      await this.options.interrupt(sessionID)
      return "acknowledged"
    } catch {
      return "ambiguous"
    }
  }

  /** Record the outcome only for the intent this stop wrote, never a newer one. */
  private async recordInterrupt(
    storage: ControlPersistence, target: InterruptTarget, status: "acknowledged" | "ambiguous",
  ): Promise<boolean> {
    const current = await storage.get<InterruptIntent>(INTERRUPT_INTENT_KEY)
    if (!current || !sameTurn(current, target) || current.requestedAt !== target.requestedAt) return false
    await storage.put(INTERRUPT_INTENT_KEY, { ...current, status })
    return true
  }

  /** Queue handling for a stop that has no interrupt to send. */
  private async stopQueue(
    text: string | undefined,
    options: InterruptOptions,
  ): Promise<DeliveryControlResult> {
    const prepared = await this.withQueueWrite(text, options)
    if (!prepared.ok) return prepared.result
    const queued = prepared.queueWrite.kind === "queued" ? prepared.queueWrite : undefined
    return {
      ok: true,
      status: queued ? 202 : 200,
      delivery: "interrupt",
      stopRequested: false,
      ...(queued ? { queue: queued.queue } : {}),
    }
  }

  /** Write the stop's queue intent and schedule its drain in one transaction. */
  private async withQueueWrite(
    text: string | undefined,
    options: InterruptOptions,
  ): Promise<StopPreparation> {
    let queueWrite!: QueueWrite
    try {
      await this.options.storage.transaction(async () => {
        queueWrite = await this.writeQueue(text, options, false, this.options.store)
        if (queueWrite.kind === "queued") await this.options.schedule()
      })
    } catch {
      return { ok: false, result: failure("interrupt", 503, "conversation_unavailable") }
    }
    if (queueWrite.kind === "full") return { ok: false, result: failure("interrupt", 429, "queue_full") }
    return { ok: true, queueWrite }
  }

  private async writeQueue(
    text: string | undefined,
    options: InterruptOptions,
    active: boolean,
    store: ConversationStore,
  ): Promise<QueueWrite> {
    if (!text) return clearWaiting(store, active)
    const currentQueue = (await store.get()).queue ?? []
    const replace = options.replaceQueue === true || options.slack !== undefined
    if (!replace && currentQueue.length >= this.options.queueLimit) return { kind: "full", depth: currentQueue.length }
    const turn = newTurn({ state: "queued", delivery: "interrupt", digest: await turnDigest({ text, delivery: "interrupt" }) })
    const entry: QueuedMessage = {
      id: crypto.randomUUID(),
      enqueuedAt: turn.acceptedAt,
      turnID: turn.id,
      source: options.slack ? "slack" : "http",
      text,
      ...(options.slack ? { slack: options.slack } : {}),
      attempts: 0,
      nextAttemptAt: Date.now() + 5000,
    }
    const result = await store.enqueue(entry, this.options.queueLimit, replace)
    if (result.kind !== "enqueued") return { kind: "full", depth: result.depth }
    if (options.identity) turn.controlFollowUp = true
    await store.beginTurn({ ...turn, queueID: entry.id })
    return { kind: "queued", queue: { id: result.id, position: result.position, depth: result.depth } }
  }
}

/** What a stop result means to the person who asked for it. */
export function stopMessage(result: DeliveryControlResult, followUp: string | undefined): string {
  if (!result.ok) {
    const outcome = result.outcome === "ambiguous" ? "outcome is unknown; the hold and follow-up are retained" : "was refused"
    return `Stop ${outcome}: ${result.error}`
  }
  if (result.outcome === "waiting_for_runtime") {
    return "Stop requested. Waiting to reconnect to the runtime. Queued follow-ups stay in place until usage settles."
  }
  if (result.stopRequested) {
    return `Stop requested; runtime stop is unconfirmed. Usage settlement must finish before ${followUp ? "the queued follow-up" : "another turn"}.`
  }
  return followUp ? "Follow-up queued; no active turn needed interruption." : "Queued follow-ups cleared; no active turn needed interruption."
}

function isActive(state: ConversationState): state is ConversationState & { sessionID: string } {
  return (state.phase === "running" || state.phase === "settling") && Boolean(state.sessionID)
}

async function clearWaiting(store: ConversationStore, active: boolean): Promise<QueueWrite> {
  const state = await store.get()
  await store.clearQueue()
  if (!active && state.phase === "queued") await store.patch({ phase: "idle" })
  return { kind: "cleared" }
}

function unknownControl(delivery: "steer" | "interrupt"): DeliveryControlResult {
  return {
    ...failure(delivery, 502, "Delivery outcome is unknown. Do not resend. Check with HTTP POST messages/replay using the original request."),
    outcome: "ambiguous",
    ...(delivery === "steer" ? { consumed: null } : {}),
  }
}

function controlResult(row: ControlReceipt, acknowledged: boolean): DeliveryControlResult {
  return {
    ...(acknowledged ? { ok: true, status: 200, delivery: row.delivery, outcome: "acknowledged" as const } : unknownControl(row.delivery)),
    turnID: row.target.turnID, sessionID: row.target.sessionID,
    ...(row.delivery === "steer" ? { consumed: null } : {
      stopRequested: true, observedStop: null, settled: false, queue: row.queue,
    }),
  }
}

const interruptStatuses = { waiting_for_runtime: 202, acknowledged: 200, ambiguous: 502 }

function interruptResponse(outcome: InterruptOutcome, queueWrite: QueueWrite, turnID?: string): DeliveryControlResult {
  return {
    ok: outcome !== "ambiguous",
    status: interruptStatuses[outcome],
    ...(outcome === "ambiguous" ? { error: "interrupt outcome is unknown" } : {}),
    delivery: "interrupt",
    outcome,
    ...(queueWrite.kind === "queued" ? { queue: queueWrite.queue } : {}),
    stopRequested: true,
    turnID,
    observedStop: null,
    settled: false,
  }
}

function matchesLiveTurn(state: ConversationState, target: InterruptTarget): boolean {
  return isActive(state) && state.turnID === target.turnID && state.sessionID === target.sessionID &&
    (validTime(state.runStartedAt) ? state.runStartedAt : null) === target.runStartedAt &&
    (state.budgetReservation?.reservationID ?? null) === target.reservationID
}

function failure(
  delivery: DeliveryControlResult["delivery"],
  status: number,
  error: string,
): DeliveryControlResult {
  return { ok: false, status, error, delivery }
}
