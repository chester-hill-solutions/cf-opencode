import type { ConversationEvent } from "../events"
import { ConversationStore, type ConversationState, type SlackTarget } from "../state"
import { newTurn, turnDigest } from "../turns"
import { backend } from "../blood/backend"
import type {
  DeliveryControlResultJson,
  DeliveryInterruptIntentJson,
  DeliveryInterruptTargetJson,
  DeliveryQueueWriteJson,
  TurnCancellationResultJson,
} from "../blood/api-delivery-controls"

export interface DeliveryControlResult {
  ok: boolean
  status: number
  error?: string
  delivery: "steer" | "interrupt"
  outcome?: InterruptOutcome
  queue?: { id: string; position: number; depth: number }
  stopRequested?: boolean
  turnID?: string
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
  steer(sessionID: string, text: string): Promise<void>
  interrupt(sessionID: string): Promise<void>
  schedule(): Promise<void>
  event(event: ConversationEvent): Promise<void>
}

/** Minimal storage surface shared by the real DO storage and focused tests. */
export interface DeliveryControlStorage {
  get<T>(key: string): Promise<T | undefined>
  put(key: string, value: unknown): Promise<void>
  transaction<T>(task: () => Promise<T>): Promise<T>
}

/** One interrupt or cancel request. */
export interface InterruptOptions {
  replaceQueue?: boolean
  requireActive?: boolean
  slack?: SlackTarget
  idempotencyKey?: string
  turnID?: string
}

/** The turn a stop was prepared against. */
type InterruptTarget = DeliveryInterruptTargetJson

type InterruptIntent = DeliveryInterruptIntentJson

export type TurnCancellationResult =
  | { ok: true; queuedCleared: boolean }
  | { ok: false; status: number; error?: string }

type StopPreparation =
  | { ok: false; result: DeliveryControlResultJson }
  | { ok: true; queueWrite: QueueWrite }

type QueueWrite = DeliveryQueueWriteJson

const INTERRUPT_INTENT_KEY = backend.deliveryConstants().intentKey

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

  async steer(text: string): Promise<DeliveryControlResult> {
    const textPlan = backend.deliverySteerText({ text })
    if (!textPlan.proceed) return textPlan.result
    return this.options.withLock(async () => {
      const unavailable = backend.deliveryRefusal({
        delivery: "steer",
        stage: "unavailable",
        flagged: await this.unavailableFlag(),
      })
      if (unavailable) return unavailable
      const admission = backend.deliveryRefusal({
        delivery: "steer",
        stage: "admitting",
        flagged: Boolean(this.options.admitting()),
      })
      if (admission) return admission
      const active = backend.deliverySteerActive({ state: await this.options.store.get() })
      if (!active.proceed) return active.result
      let failed = false
      try {
        await this.options.steer(active.sessionID, textPlan.guidance)
      } catch {
        failed = true
      }
      const outcome = backend.deliverySteerOutcome({ failed, sessionID: active.sessionID })
      if (outcome.event) await this.options.event(outcome.event).catch(() => {})
      return outcome.result
    })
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
        return head.result
      })
    } catch {
      return backend.deliveryCancelUnavailable()
    }
  }

  /** A stop is either a queue action or an interrupt; both run under the lock. */
  private async stopLocked(text: string | undefined, options: InterruptOptions): Promise<DeliveryControlResult> {
    const external = await this.unavailableRefusal()
    if (external) return external
    const before = await this.options.store.get()
    const decision = backend.deliveryStopDecision({ state: before, options })
    if (decision.action === "refuse") return decision.result
    if (decision.action === "queue") return this.stopQueue(text, options)
    return this.interruptTurn(text, before, options)
  }

  /** Normal turn observation reconnects a running turn before attempting its pending stop. */
  async resumeDeferredStop(): Promise<void> {
    const deferred = await this.options.storage.get<InterruptIntent>(INTERRUPT_INTENT_KEY)
    if (!deferred || !backend.deliveryIntentWaiting({ intent: deferred }) ||
      !this.options.runtimeAvailable()) return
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
      const plan = backend.deliveryClaimDeferred({ current: current ?? null, state, deferred })
      if (!plan.claim) return false
      await this.options.storage.put(INTERRUPT_INTENT_KEY, plan.intent)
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

  /** Interrupt the turn this stop was prepared against, behind a durable intent fence. */
  private async interruptTurn(
    text: string | undefined,
    before: ConversationState,
    options: InterruptOptions,
  ): Promise<DeliveryControlResult> {
    const target = backend.deliveryInterruptTarget({ state: before, now: Date.now() })
    const deferred = !this.options.runtimeAvailable()
    const defer = backend.deliveryInterruptDefer({ deferred, target, text: text ?? null, options })
    if (defer.action === "refuse") return defer.result
    const intent = defer.intent
    let preparation: StopPreparation
    try {
      preparation = await this.options.storage.transaction(async (): Promise<StopPreparation> => {
        const state = await this.options.store.get()
        const gate = backend.deliveryPrepareGate({
          state,
          target,
          admitting: Boolean(this.options.admitting()),
        })
        if (gate.action === "refuse") return { ok: false, result: gate.result }
        const existing = await this.options.storage.get<InterruptIntent>(INTERRUPT_INTENT_KEY)
        const pending = backend.deliveryPreparePending({ existing: existing ?? null, target })
        if (pending.action === "refuse") return { ok: false, result: pending.result }
        let queueWrite: QueueWrite
        if (text) {
          queueWrite = await this.writeQueue(text, options, true)
          const check = backend.deliveryQueueWriteCheck({ queueWrite })
          if (!check.ok) return { ok: false, result: check.result }
        } else {
          queueWrite = { kind: "unchanged" }
        }
        const marked = await this.options.store.markTurnStopRequested(target.turnID)
        const mark = backend.deliveryPrepareMark({ marked, options })
        if (mark.action === "refuse") return { ok: false, result: mark.result }
        await this.options.storage.put(INTERRUPT_INTENT_KEY, intent)
        if (backend.deliveryIntentWaiting({ intent })) await this.options.schedule()
        return { ok: true, queueWrite }
      })
    } catch {
      return backend.deliveryInterruptUnavailable()
    }
    if (!preparation.ok) return preparation.result
    const outcome: InterruptOutcome = deferred ? "waiting_for_runtime" : await this.dispatchInterrupt(target)
    if (!deferred) await this.options.schedule().catch(() => {})
    return backend.deliveryInterruptResponse({
      outcome,
      queueWrite: preparation.queueWrite,
      turnID: target.turnID ?? null,
    })
  }

  private async dispatchInterrupt(target: InterruptTarget): Promise<"acknowledged" | "ambiguous"> {
    let failed = false
    try {
      await this.options.interrupt(target.sessionID)
    } catch {
      failed = true
    }
    const outcome = backend.deliveryInterruptOutcome({ failed }).outcome
    await this.recordInterrupt(target, outcome)
    return outcome
  }

  /** Record the outcome only for the intent this stop wrote, never a newer one. */
  private async recordInterrupt(target: InterruptTarget, status: "acknowledged" | "ambiguous"): Promise<void> {
    await this.options.storage.transaction(async () => {
      const current = await this.options.storage.get<InterruptIntent>(INTERRUPT_INTENT_KEY)
      const plan = backend.deliveryRecordIntent({ current: current ?? null, target, status })
      if (plan.write) await this.options.storage.put(INTERRUPT_INTENT_KEY, plan.intent)
    }).catch(() => {})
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
        const plan = await this.writeQueue(text, options, false)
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
  ): Promise<QueueWrite> {
    const state = await this.options.store.get()
    const plan = backend.deliveryQueuePlan({
      state,
      text: text ?? null,
      options,
      active,
      queueLimit: this.options.queueLimit,
    })
    if (plan.kind === "cleared") {
      await this.options.store.clearQueue()
      if (plan.patchIdle) await this.options.store.patch({ phase: "idle" })
      return plan
    }
    if (plan.kind === "full") return plan
    const digest = await turnDigest({ text: plan.text, delivery: "interrupt" })
    const turn = newTurn({ state: "queued", delivery: "interrupt", digest })
    const id = crypto.randomUUID()
    const entry = backend.deliveryQueueEntry({
      plan,
      options,
      id,
      turnID: turn.id,
      enqueuedAt: turn.acceptedAt,
      now: Date.now(),
    })
    const result = await this.options.store.enqueue(entry, plan.limit, plan.replace)
    const outcome = backend.deliveryQueueOutcome({ result })
    if (outcome.kind !== "queued") return outcome
    await this.options.store.beginTurn({ ...turn, queueID: entry.id })
    return outcome
  }
}

/** What a stop result means to the person who asked for it. */
export function stopMessage(result: DeliveryControlResult, followUp: string | undefined): string {
  return backend.deliveryStopMessage({ result, followUp: followUp ?? null })
}
