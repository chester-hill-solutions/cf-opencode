import { repositoryTurn, sealRepositoryTurn } from "../provider-channel/repository-turn"
import type { ConversationEvent } from "../events"
import { ConversationStore, type ConversationState, type QueuedMessage, type SlackTarget } from "../state"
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
interface InterruptTarget {
  turnID?: string
  sessionID: string
  runStartedAt: number | null
  reservationID: string | null
  requestedAt: number
}

interface InterruptIntent extends InterruptTarget {
  status: "waiting_for_runtime" | "requested" | "acknowledged" | "ambiguous"
}

export type TurnCancellationResult =
  | { ok: true; queuedCleared: boolean }
  | { ok: false; status: number; error?: string }

type StopPreparation =
  | { ok: false; result: DeliveryControlResult }
  | { ok: true; queueWrite: QueueWrite }

type QueueWrite =
  | { kind: "queued"; queue: { id: string; position: number; depth: number } }
  | { kind: "full"; depth: number }
  | { kind: "cleared" }
  /** A bare interrupt only targets the active turn. */
  | { kind: "unchanged" }

const INTERRUPT_INTENT_KEY = "interruptIntent"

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

  async steer(text: string): Promise<DeliveryControlResult> {
    const guidance = text.trim()
    if (!guidance) return failure("steer", 400, "steer_text_required")
    return this.options.withLock(async () => {
      try {
        if (await this.options.unavailable()) return failure("steer", 503, "conversation_unavailable")
      } catch {
        return failure("steer", 503, "conversation_unavailable")
      }
      if (this.options.admitting()) return failure("steer", 409, "admission_in_progress")
      const state = await this.options.store.get()
      if (state.phase !== "running" || !state.sessionID || state.budgetReservation?.dispatched !== true) {
        return failure("steer", 409, "no_active_turn")
      }
      try {
        await this.options.steer(state.sessionID, guidance)
      } catch {
        return {
          ...failure("steer", 502, "steer outcome is unknown"),
          outcome: "ambiguous",
        }
      }
      await this.options.event({ type: "steered", sessionID: state.sessionID }).catch(() => {})
      return { ok: true, status: 200, delivery: "steer", outcome: "acknowledged", consumed: null }
    })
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
        if (removed === "removed_head" && (await this.options.store.get()).queue?.length) {
          await this.options.schedule()
        }
        return { ok: true, queuedCleared: true }
      })
    } catch {
      return { ok: false, status: 503, error: "conversation_unavailable" }
    }
  }

  /** A stop is either a queue action or an interrupt; both run under the lock. */
  private async stopLocked(text: string | undefined, options: InterruptOptions): Promise<DeliveryControlResult> {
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
    const outcome = deferred ? "waiting_for_runtime" : await this.dispatchInterrupt(target)
    if (!deferred) await this.options.schedule().catch(() => {})
    return interruptResponse(outcome, preparation.queueWrite, target.turnID)
  }

  /** Re-read the turn under the storage transaction and record the intent before interrupting. */
  private async prepareInterrupt(
    text: string | undefined,
    options: InterruptOptions,
    target: InterruptIntent,
  ): Promise<StopPreparation> {
    return this.options.storage.transaction(async (): Promise<StopPreparation> => {
      const refused = await this.interruptRefusal(target, text, options)
      if (refused) return { ok: false, result: refused }
      const queueWrite = text ? await this.writeQueue(text, options, true) : { kind: "unchanged" as const }
      if (queueWrite.kind === "full") return { ok: false, result: failure("interrupt", 429, "queue_full") }
      const marked = await this.options.store.markTurnStopRequested(target.turnID)
      if (options.turnID && !marked) {
        return { ok: false, result: failure("interrupt", 409, "cannot_target") }
      }
      await this.persistInterrupt(target)
      return { ok: true, queueWrite }
    })
  }

  private async interruptRefusal(target: InterruptIntent, text: string | undefined, options: InterruptOptions) {
    if (!await this.canPrepareStop(target, text, options)) return failure("interrupt", 409, "runtime_unavailable")
    const state = await this.options.store.get()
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

  private async persistInterrupt(intent: InterruptIntent): Promise<void> {
    await sealRepositoryTurn(this.options.storage, intent)
    await this.options.storage.put(INTERRUPT_INTENT_KEY, intent)
    if (intent.status === "waiting_for_runtime") await this.options.schedule()
  }

  private async dispatchInterrupt(target: InterruptTarget): Promise<"acknowledged" | "ambiguous"> {
    const outcome = await this.sendInterrupt(target.sessionID)
    await this.recordInterrupt(target, outcome)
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
  private async recordInterrupt(target: InterruptTarget, status: "acknowledged" | "ambiguous"): Promise<void> {
    await this.options.storage.transaction(async () => {
      const current = await this.options.storage.get<InterruptIntent>(INTERRUPT_INTENT_KEY)
      if (current && sameTurn(current, target) && current.requestedAt === target.requestedAt) {
        await this.options.storage.put(INTERRUPT_INTENT_KEY, { ...current, status })
      }
    }).catch(() => {})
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
    options: { replaceQueue?: boolean; slack?: SlackTarget; idempotencyKey?: string },
  ): Promise<StopPreparation> {
    let queueWrite!: QueueWrite
    try {
      await this.options.storage.transaction(async () => {
        queueWrite = await this.writeQueue(text, options, false)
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
    options: { replaceQueue?: boolean; slack?: SlackTarget; idempotencyKey?: string },
    active: boolean,
  ): Promise<QueueWrite> {
    const state = await this.options.store.get()
    if (!text) {
      await this.options.store.clearQueue()
      if (!active && (state.phase ?? "idle") === "queued") await this.options.store.patch({ phase: "idle" })
      return { kind: "cleared" }
    }
    const currentQueue = state.queue ?? []
    const replace = options.replaceQueue === true || options.slack !== undefined
    if (!replace && currentQueue.length >= this.options.queueLimit) return { kind: "full", depth: currentQueue.length }
    const turn = newTurn({ state: "queued", delivery: "interrupt", digest: await turnDigest({ text, delivery: "interrupt" }) })
    const entry: QueuedMessage = {
      id: crypto.randomUUID(),
      enqueuedAt: turn.acceptedAt,
      turnID: turn.id,
      source: options.slack ? "slack" : "http",
      text,
      ...(options.idempotencyKey ? { idempotencyKey: options.idempotencyKey } : {}),
      ...(options.slack ? { slack: options.slack } : {}),
      attempts: 0,
      nextAttemptAt: Date.now() + 5000,
    }
    const result = await this.options.store.enqueue(entry, this.options.queueLimit, replace)
    if (result.kind !== "enqueued") return { kind: "full", depth: result.depth }
    await this.options.store.beginTurn({ ...turn, queueID: entry.id })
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

function interruptTarget(state: ConversationState & { sessionID: string }): InterruptTarget {
  return {
    ...(state.turnID ? { turnID: state.turnID } : {}),
    sessionID: state.sessionID,
    runStartedAt: validTime(state.runStartedAt) ? state.runStartedAt : null,
    reservationID: state.budgetReservation?.reservationID ?? null,
    requestedAt: Date.now(),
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

function sameTurn(intent: InterruptIntent, target: InterruptTarget): boolean {
  return intent.sessionID === target.sessionID && (intent.runStartedAt ?? null) === target.runStartedAt &&
    (intent.reservationID ?? null) === target.reservationID && (intent.turnID === undefined || intent.turnID === target.turnID)
}

function validTime(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
}

function failure(
  delivery: DeliveryControlResult["delivery"],
  status: number,
  error: string,
): DeliveryControlResult {
  return { ok: false, status, error, delivery }
}
