import { deliveryControlsBackend as backend } from "../blood/api-delivery-controls"
import type { DeliveryControlResultJson, TurnCancellationResultJson } from "../blood/api-delivery-controls"
import { fencePendingApprovals, INTERRUPT_INTENT_KEY } from "./permission-dispatch"
import { recordAcceptedSteering } from "./turn-retry-state"
import { repositoryTurn, sealRepositoryTurn } from "../provider-channel/repository-turn"
import type { ConversationEvent } from "../events"
import { ConversationStore, type ConversationState, type KeyValueStorage, type SlackTarget } from "../state"
import {
  acknowledgeControl, interruptTarget, readControl, reserveControl, sameTurn, validTime,
  type ControlIdentity, type ControlPersistence, type ControlReceipt, type ControlStorage, type ControlTarget,
} from "./control-receipts"
import { newTurn, turnDigest } from "../turns"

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
  const plan = backend.deliverySchedulePlan({ state, delay, now: Date.now() })
  const [observe, admission] = plan.jobs
  if (observe) await scheduler.schedule(observe.kind, observe.at, observe.payload)
  if (admission) await scheduler.schedule(admission.kind, admission.at, admission.payload)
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
    const textPlan = backend.deliverySteerText({ text })
    if (!textPlan.proceed) return textPlan.result
    return this.options.withLock(async () => {
      const prepared = await this.prepareSteer(identity).catch(() => failure("steer", 503, "conversation_unavailable"))
      if ("ok" in prepared) return prepared
      const { target, receipt } = prepared
      const messageID = `msg_steer_${crypto.randomUUID()}`
      try {
        await this.options.steer(target.sessionID, textPlan.guidance, messageID)
      } catch {
        if (receipt) return controlResult(receipt, false)
        return backend.deliverySteerOutcome({ failed: true, sessionID: target.sessionID }).result
      }
      await this.recordSteering(target, messageID)
      if (receipt && identity && !await acknowledgeControl(this.options.storage, identity.key, receipt).catch(() => false)) {
        return controlResult(receipt, false)
      }
      const outcome = backend.deliverySteerOutcome({ failed: false, sessionID: target.sessionID })
      if (outcome.event) await this.options.event(outcome.event).catch(() => {})
      return receipt ? controlResult(receipt, true) : outcome.result
    })
  }

  private async recordSteering(target: ControlTarget, messageID: string) {
    if (!target.turnID) return
    // Accepted steering supersedes an unprompted automatic continuation for this turn.
    const steering = await recordAcceptedSteering(this.options.store, {
      turnID: target.turnID, sessionID: target.sessionID, at: Date.now(), messageID,
    }).catch(() => undefined)
    if (steering?.superseded) await this.options.schedule().catch(() => {})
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
      const active = backend.deliverySteerActive({ state })
      if (!active.proceed) return active.result
      const target = interruptTarget({ ...state, sessionID: active.sessionID })
      const receipt = identity && await reserveControl(txn ?? this.options.storage, identity, target)
      return { target, receipt }
    }
    return identity ? this.options.storage.transaction(prepare) : prepare()
  }

  async stop(
    followUp?: string,
    options: InterruptOptions = {},
  ): Promise<DeliveryControlResult> {
    const text = backend.deliveryStopText({ followUp: followUp ?? null }).text ?? undefined
    return this.options.withLock(() => this.stopLocked(text, options))
  }

  async cancel(turnID: string): Promise<TurnCancellationResult> {
    return this.options.withLock(async () => {
      const turn = await this.options.store.getTurn(turnID)
      const decision = backend.deliveryCancelDecision({ turn: turn ?? null })
      if (decision.action === "respond") return decision.result
      if (decision.action === "queued") return this.cancelWaitingTurn(turnID)
      const result = await this.stopLocked(undefined, { turnID, requireActive: true })
      return backend.deliveryCancelStopResult({ result })
    })
  }

  private async cancelWaitingTurn(turnID: string): Promise<TurnCancellationResult> {
    try {
      return await this.options.storage.transaction(async (): Promise<TurnCancellationResultJson> => {
        const removed = await this.options.store.cancelQueuedTurn(turnID)
        const plan = backend.deliveryCancelRemoved({ removed })
        if (plan.action === "refuse" || plan.action === "response") return plan.result
        const state = await this.options.store.get()
        const head = backend.deliveryCancelRemovedHead({ state })
        if (head.schedule) await this.options.schedule()
        else await this.options.cancelAdmission()
        return head.result
      })
    } catch {
      return backend.deliveryCancelUnavailable()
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
    if (!deferred || !backend.deliveryIntentWaiting({ intent: deferred }) || !this.options.runtimeAvailable()) return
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

  private async unavailableFlag(): Promise<boolean> {
    try {
      return Boolean(await this.options.unavailable())
    } catch {
      return true
    }
  }

  /** Unavailable authority or an admission in flight cannot be stopped. */
  private async unavailableRefusal(): Promise<DeliveryControlResultJson | null> {
    const unavailable = backend.deliveryRefusal({
      delivery: "interrupt",
      stage: "unavailable",
      flagged: await this.unavailableFlag(),
    })
    if (unavailable) return unavailable
    return backend.deliveryRefusal({
      delivery: "interrupt",
      stage: "admitting",
      flagged: Boolean(this.options.admitting()),
    })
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
    return backend.deliveryInterruptResponse({ outcome, queueWrite: preparation.queueWrite, turnID: target.turnID ?? null })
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
    return backend.deliveryStopQueueResult({ queueWrite: prepared.queueWrite })
  }

  /** Write the stop's queue intent and schedule its drain in one transaction. */
  private async withQueueWrite(
    text: string | undefined,
    options: InterruptOptions,
  ): Promise<StopPreparation> {
    let queueWrite: QueueWrite
    try {
      queueWrite = await this.options.storage.transaction(async () => {
        const plan = await this.writeQueue(text, options, false, this.options.store)
        if (plan.kind === "queued") await this.options.schedule()
        return plan
      })
    } catch {
      return { ok: false, result: backend.deliveryInterruptUnavailable() }
    }
    const check = backend.deliveryQueueWriteCheck({ queueWrite })
    if (!check.ok) return { ok: false, result: check.result }
    return { ok: true, queueWrite }
  }

  private async writeQueue(
    text: string | undefined,
    options: InterruptOptions,
    active: boolean,
    store: ConversationStore,
  ): Promise<QueueWrite> {
    const state = await store.get()
    const queueOptions = { replaceQueue: options.replaceQueue, slack: options.slack }
    const plan = backend.deliveryQueuePlan({
      state,
      text: text ?? null,
      options: queueOptions,
      active,
      queueLimit: this.options.queueLimit,
    })
    if (plan.kind === "cleared") {
      await store.clearQueue()
      if (plan.patchIdle) await store.patch({ phase: "idle" })
      return plan
    }
    if (plan.kind === "full") return plan
    const digest = await turnDigest({ text: plan.text, delivery: "interrupt" })
    const turn = newTurn({ state: "queued", delivery: "interrupt", digest })
    const id = crypto.randomUUID()
    const entry = backend.deliveryQueueEntry({
      plan,
      options: queueOptions,
      id,
      turnID: turn.id,
      enqueuedAt: turn.acceptedAt,
      now: Date.now(),
    })
    const result = await store.enqueue(entry, plan.limit, plan.replace)
    const outcome = backend.deliveryQueueOutcome({ result })
    if (outcome.kind !== "queued") return outcome
    if (options.identity) turn.controlFollowUp = true
    await store.beginTurn({ ...turn, queueID: entry.id })
    return outcome
  }
}

/** What a stop result means to the person who asked for it. */
export function stopMessage(result: DeliveryControlResult, followUp: string | undefined): string {
  return backend.deliveryStopMessage({ result, followUp: followUp ?? null })
}

function isActive(state: ConversationState): state is ConversationState & { sessionID: string } {
  return (state.phase === "running" || state.phase === "settling") && Boolean(state.sessionID)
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
