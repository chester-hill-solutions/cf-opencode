import type { makeClient, ContainerPort } from "../opencode"
import {
  ConversationStore,
  type BudgetReservation,
  type ConversationState,
  type KeyValueStorage,
} from "../state"
import {
  failureKey,
  isSettled,
  lastTurnPair,
  latestAssistantReply,
  latestToolActivityAt,
  turnMessages,
  turnFailure,
  type MessageInfo,
  type TurnFailure,
} from "../messages"
import type { ConversationEvent } from "../events"
import type { ConversationUsage } from "./usage"
import { mutateConversation, type ConversationTransactionStorage } from "./mutation"
import type { AdmissionJobs } from "./admissions"
import type { HarnessSettings } from "../settings"
import { answerHint, describeForm, formButtons, type Form } from "../slack-forms"
import { logEvent } from "../log"
import { emitConversationTelemetry, type ConversationTelemetryInput } from "./telemetry"
import { hasVerifiedStop, type TurnFailureReason } from "../turns"
import { SETTLEMENT_BACKOFF_AFTER_MS } from "../settlement"
import { ConversationTurnRetry } from "./turn-retry"
import type { RepositoryPermissionSummary } from "../repository-inspection"
import { sessionStreamReader, streamReservation, type SessionPoll } from "./session-observation"

export type Observation = { messages: MessageInfo[]; reply: string; settled: boolean; failure: TurnFailure | undefined }

export type PermissionSummary = RepositoryPermissionSummary

type TurnEvidence =
  | { messages: MessageInfo[]; reason?: never }
  | { messages?: never; reason: "turn_timed_out" }

interface StreamOwner {
  token: number
  sessionID: string
  controller: AbortController
  reader?: Pick<ReadableStreamDefaultReader<Uint8Array>, "cancel">
  cancelled: boolean
  flight: Promise<void>
}

export interface ConversationTurnExecutionOptions {
  conversationID: string
  storage: ConversationTransactionStorage
  store: ConversationStore
  usage: Pick<ConversationUsage, "refresh" | "recordContext">
  checkpoints: { capture(): Promise<boolean>; verify?: never } |
    { verify(state: ConversationState): Promise<boolean>; capture?: never }
  controlPlane: {
    pendingForms(sessionID: string): Promise<Form[]>
    applyRepositoryInspectionGrant?(sessionID: string, turnID: string, request: RepositoryPermissionSummary): Promise<boolean>
  }
  runtime: {
    startup?: import("./startup-context").StartupMetadata
    openStream?(open: (port: ContainerPort) => Promise<Response>): Promise<Response>
    withClient<T>(fn: (client: ReturnType<typeof makeClient>) => Promise<T>, recoverOnRejection?: boolean,
      poll?: SessionPoll): Promise<T>
  }
  guards: {
    recovering(): boolean
    hasPendingUpgrade(): Promise<boolean>
  }
  /** Shared control lock; retry claim/dispatch serializes with stop and steer. */
  withLock?<T>(task: () => Promise<T>): Promise<T>
  delivery: {
    event(event: ConversationEvent, options?: { slack?: boolean }): Promise<void>
    toSlack(event: ConversationEvent): Promise<void>
    slack(method: string, body: Record<string, unknown>): Promise<Record<string, unknown>>
    count(name: string): Promise<void>
    slackBotToken(): string | undefined
  }
  conversationKey(): string | undefined
  jobs(storage: KeyValueStorage): AdmissionJobs
  settings(): Promise<Pick<HarnessSettings, "streaming">>
  /** Bound on one runtime read; a hung read must not wedge the pump for the instance. */
  observeTimeoutMs?: number
  releaseBudgetReservation(reservation: BudgetReservation): Promise<boolean>
  finalReply?(state: ConversationState, text: string, assistantID?: string): Promise<void>
  workspaceAccess?: { observe<T extends Observation>(state: ConversationState, observed: T): Promise<T> }
  /** Host lifecycle fence for terminal observation and settlement. The observation is complete before this runs. */
  terminalFence?(state: ConversationState, continueTerminal: () => Promise<boolean>): Promise<boolean>
  waitUntil(promise: Promise<unknown>): void
  /** Post-turn review of the user prompt and reply. It must never affect settlement. */
  memoryReview?(turn: { user: string; assistant: string }): void
  telemetry?(input: ConversationTelemetryInput): void
  tracing?: {
    settle(attributes: Record<string, string | number | boolean>, run: () => Promise<void>): Promise<void>
    traceId(): string | undefined
  }
}

const POLL_MS = 2_000
/** A single observation must answer, or the pump flag wedges the whole instance. */
const OBSERVE_TIMEOUT_MS = 30_000
/**
 * The longest a pump may own the turn. Every read inside one is bounded, so a
 * latch older than this belongs to an await that will never return; expiring it
 * is the difference between one duplicate delivery and a permanently stuck turn.
 */
const PUMP_LATCH_MS = 10 * 60_000
const STREAM_STOP_WAIT_MS = 10_000
const DELIVERY_RETRY_BASE_MS = 5_000
const DELIVERY_RETRY_MAX_MS = 5 * 60_000
/** A settlement that outlived its turn may need an operator, so poll it slowly. */
const PAUSED_SETTLEMENT_POLL_MS = 60_000
/**
 * Past this age a dispatched turn will never settle: the provider outcome it
 * needs cannot appear, so polling only keeps a container alive. An operator
 * retires the reservation (`retry` re-observes, `abandon` writes the spend off).
 */
const STALLED_SETTLEMENT_MS = 60 * 60_000

interface FormRetries {
  sessionID: string
  forms: Record<string, { attempts: number; nextAttemptAt: number }>
}

/** Owns the reply poll and the one native OpenCode event stream for a turn. */
export class ConversationTurnExecution {
  private streaming = false
  private pumpStartedAt?: number
  private pumpToken = 0
  private seenEvents = new Map<string, number>()
  private streamState = "idle"
  private streamOwner?: StreamOwner
  private nextStreamToken = 0
  private readonly retry: ConversationTurnRetry
  private readonly jobs: AdmissionJobs

  constructor(private readonly options: ConversationTurnExecutionOptions) {
    this.jobs = options.jobs(options.storage)
    this.retry = new ConversationTurnRetry({
      conversationID: options.conversationID,
      store: options.store,
      withLock: options.withLock ?? (task => task()),
      runtime: options.runtime,
      delivery: options.delivery,
      jobs: this.jobs,
    })
  }

  get isStreaming(): boolean { return this.streaming }
  private get observeTimeout(): number { return this.options.observeTimeoutMs ?? OBSERVE_TIMEOUT_MS }
  get isPumping(): boolean { return this.pumpStartedAt !== undefined }
  get currentStreamState(): string { return this.streamState }
  get observedEvents(): ReadonlyMap<string, number> { return new Map(this.seenEvents) }

  async startStream(sessionID: string): Promise<void> {
    if (this.streamOwner || !this.options.runtime.openStream) return
    const owner: StreamOwner = {
      token: ++this.nextStreamToken,
      sessionID,
      controller: new AbortController(),
      cancelled: false,
      flight: Promise.resolve(),
    }
    this.streamOwner = owner
    this.streaming = true
    owner.flight = this.runStream(owner, this.options.runtime.openStream)
    await owner.flight
  }

  /** Stop only this native stream; a stuck setup/read returns false at the bound. */
  async stopStream(): Promise<boolean> {
    const owner = this.streamOwner
    if (!owner) return true
    this.cancelStream()
    let timeout: ReturnType<typeof setTimeout> | undefined
    const completed = await Promise.race([
      owner.flight.then(() => true, () => true),
      new Promise<boolean>((resolve) => { timeout = setTimeout(() => resolve(false), STREAM_STOP_WAIT_MS) }),
    ])
    if (timeout) clearTimeout(timeout)
    return completed
  }

  /** Synchronously fence an old reader before its physical container is stopped. */
  cancelStream(): void {
    const owner = this.streamOwner
    if (!owner || owner.cancelled) return
    owner.cancelled = true
    owner.controller.abort()
    if (owner.reader) {
      void owner.reader.cancel().catch(() => {
        // Abort/cancel are best-effort; the owner remains fenced either way.
      })
    }
  }

  private owns(owner: StreamOwner): boolean {
    return this.streamOwner === owner && !owner.cancelled
  }

  private async runStream(owner: StreamOwner, openStream: NonNullable<ConversationTurnExecutionOptions["runtime"]["openStream"]>): Promise<void> {
    const timeout = setTimeout(() => owner.controller.abort(), 10 * 60_000)
    try {
      const settings = await this.options.settings().catch(() => undefined)
      if (!this.owns(owner) || !settings?.streaming) return
      const response = await openStream((port) => port.fetch("http://container/api/event", {
        headers: { accept: "text/event-stream" },
        signal: owner.controller.signal,
      }))
      if (!this.owns(owner)) {
        await response.body?.cancel().catch(() => {})
        return
      }
      if (!response.ok || !response.body) {
        this.streamState = `http ${response.status}`
        return
      }
      this.streamState = "opened"
      const reader = response.body.getReader()
      owner.reader = reader
      const readChunk = sessionStreamReader(reader, this.options.storage, () => this.owns(owner), (message) => {
        if (!this.owns(owner)) return
        let parsed: { type?: string; data?: { sessionID?: string } } | undefined
        if (message.data) {
          try {
            parsed = JSON.parse(message.data) as { type?: string }
          } catch {
            parsed = undefined
          }
        }
        const name = message.event && message.event !== "message" ? message.event : parsed?.type
        if (!name || !this.owns(owner)) return
        this.seenEvents.set(name, (this.seenEvents.get(name) ?? 0) + 1)
        if (name === "session.execution.succeeded" || name === "session.execution.failed" ||
          name === "session.execution.interrupted" || name === "form.created" ||
          name === "form.replied" || name === "form.cancelled") {
          return () => this.options.waitUntil(this.pumpOnce())
        }
        if ((name === "session.step.ended" || name === "session.step.failed" ||
          name === "session.usage.recorded" || name === "session.usage.updated") &&
          parsed?.data?.sessionID === owner.sessionID && this.owns(owner)) {
          return () => this.options.waitUntil(this.options.usage.refresh(owner.sessionID).catch(() => {}))
        }
        return undefined
      })
      for (;;) {
        const done = await readChunk()
        if (!this.owns(owner) || done) break
      }
    } catch (error) {
      if (this.owns(owner)) this.streamState = errorMessage(error)
    } finally {
      clearTimeout(timeout)
      const stillOwner = this.streamOwner === owner
      if (stillOwner) {
        this.streamOwner = undefined
        this.streaming = false
      }
      if (stillOwner && !owner.cancelled) {
        const hold = await streamReservation(this.options.storage, this.options.store)
        if (hold?.dispatched) {
          await this.jobs.schedule("turn:observe", Date.now() + POLL_MS, {
            reservationID: hold.reservationID,
            reservationDate: hold.date,
            sessionID: owner.sessionID,
            reason: "stream-ended",
          })
        }
      }
    }
  }

  /** One poll: deliver new assistant text, permissions, settle + checkpoint. */
  async pumpOnce(): Promise<boolean> {
    if (this.pumpLatchOpen() || this.options.guards.recovering()) return false
    const token = this.beginPump()
    try {
      if (await this.options.guards.hasPendingUpgrade()) return false
      const state = await this.options.store.get()
      if (!state.sessionID) {
        await this.options.store.advance("idle")
        return true
      }
      const phase = state.phase ?? "idle"
      if (phase !== "running" && phase !== "settling") return true
      const sessionID = state.sessionID
      const resumed = await this.retry.resume(state)
      if (!resumed) return false
      const observed = await this.observe(state, sessionID, resumed.baseline)
      this.observeToolActivity(state, sessionID, resumed.baseline, observed)
      await this.observeRequestedStop(state.turnID, sessionID)
      const continueObservation = async () => {
        if (observed.reply && observed.reply !== state.lastReply) {
          await this.options.delivery.event({ type: "assistant", text: observed.reply, turnID: state.turnID }, { slack: false })
          await this.options.store.patch({ lastReply: observed.reply })
        }
        // An unavailable list is not an empty authoritative snapshot.
        if (observed.pending) {
          await this.pollPermissions(sessionID, state.turnID, observed.pending).catch(() => this.reportPermissionFailure())
        }
        // Connector delivery and its bookkeeping must never prevent accounting.
        await this.pollQuestions(sessionID, observed.questions).catch((error) => this.reportQuestionFailure(error))
        if (observed.settled || observed.failure) {
          return this.completeOrRetry(state, observed.reply, observed.failure, observed.messages)
        }
        return false
      }
      if (observed.settled || observed.failure) {
        return await (this.options.terminalFence
          ? this.options.terminalFence(state, continueObservation)
          : continueObservation())
      }
      return await continueObservation()
    } finally {
      this.endPump(token)
    }
  }

  /** Persist bounded tool timestamps in the background; the state store rechecks ownership. */
  private observeToolActivity(
    state: ConversationState,
    sessionID: string,
    baseline: string | undefined,
    observed: { messages: MessageInfo[]; settled: boolean; failure: TurnFailure | undefined },
  ): void {
    if (state.phase !== "running" || !state.turnID || state.sessionID !== sessionID || observed.settled || observed.failure) return
    const at = latestToolActivityAt(observed.messages, baseline)
    if (at === undefined) return
    this.options.waitUntil(this.options.store.observeToolActivity(state.turnID, sessionID, at).catch(() => false))
  }

  /** Rechecking a replaced runtime must never resume a retry or send a prompt. */
  recheckContext(sessionID: string) { return this.readContext(sessionID, "recheck") }

  private readContext(sessionID: string, poll: "context" | "recheck"): Promise<MessageInfo[]> {
    return this.options.runtime.withClient(client =>
      client.session.context({ sessionID }, { signal: AbortSignal.timeout(this.observeTimeout) }),
    poll === "context", poll) as Promise<MessageInfo[]>
  }

  /** Read the session, its permissions and questions in one bounded poll. */
  private async observe(
    state: ConversationState, sessionID: string, baseline: string | undefined,
  ): Promise<Observation & { pending: PermissionSummary[] | undefined; questions: Form[] }> {
    const [messages, pending, questions] = await Promise.all([
      this.readContext(sessionID, "context"),
      this.options.runtime.withClient((client) =>
        client.permission.list({ sessionID }, { signal: AbortSignal.timeout(this.observeTimeout) }),
      true, "permission").catch(() => undefined),
      state.slack ? this.options.controlPlane.pendingForms(sessionID).catch(() => [] as Form[]) : Promise.resolve([] as Form[]),
    ])
    const observation = {
      messages,
      pending,
      questions,
      reply: latestAssistantReply(messages, baseline),
      settled: isSettled(messages, baseline),
      failure: turnFailure(messages, baseline, state.runStartedAt),
    }
    return this.options.workspaceAccess?.observe(state, observation) ?? observation
  }

  private async completeOrRetry(
    state: ConversationState,
    reply: string,
    failure: TurnFailure | undefined,
    messages: MessageInfo[],
  ): Promise<boolean> {
    if (!failure) {
      await this.finishTurn(state, reply, undefined, { messages })
      return true
    }
    const outcome = await this.retry.retry(state, failure, messages)
    if (outcome === "scheduled" || outcome === "superseded") return false
    await this.finishTurn(state, reply, outcome, { messages })
    return true
  }

  private async observeRequestedStop(turnID: string | undefined, sessionID: string): Promise<void> {
    if (!turnID) return
    try {
      const turn = await this.options.store.getTurn(turnID)
      if (!turn?.cancellation?.requested || turn.cancellation.verified) return
      await this.options.usage.refresh(sessionID)
      await this.options.store.observeTurnStop(turnID)
    } catch {
      // Usage observation will retry. Until then there is no stop confirmation.
    }
  }

  /** Claim the turn for this pump; a late finisher must not release a newer one. */
  private beginPump(): number {
    const token = ++this.pumpToken
    this.pumpStartedAt = Date.now()
    return token
  }

  private endPump(token: number): void {
    if (this.pumpToken === token) this.pumpStartedAt = undefined
  }

  /**
   * Whether a pump still owns this turn. The latch guards against a concurrent
   * pump, not against a dead one: an await that never returned would otherwise
   * hold it for the life of the Durable Object instance.
   */
  private pumpLatchOpen(): boolean {
    if (this.pumpStartedAt === undefined) return false
    if (Date.now() - this.pumpStartedAt < PUMP_LATCH_MS) return true
    void this.options.delivery.count("pump.latch_expired").catch(() => {})
    return false
  }

  async finishTimedOutTurn(state: ConversationState, reply: string, failure: TurnFailure): Promise<void> {
    await this.finishTurn(state, reply, failure, { reason: "turn_timed_out" })
  }

  async pauseSettlement(message: string): Promise<void> {
    const current = await this.options.store.get()
    if (stalledSettlement(current)) {
      await this.closeStalledSettlement(current, message)
      return
    }
    const newlyPaused = current.settlementError !== message
    // A fresh turn is retried at the poll cadence; one that has outlived its own
    // timeout may need an operator, and a 2-second alarm loop only burns
    // invocations without changing the outcome.
    const now = Date.now()
    const started = current.runStartedAt
    const stale = typeof started === "number" && Number.isFinite(started) && started > 0 &&
      now - started > SETTLEMENT_BACKOFF_AFTER_MS
    const delay = stale ? PAUSED_SETTLEMENT_POLL_MS : POLL_MS
    const previous = current.settlementProgress
    await mutateConversation(this.options, async ({ store, jobs }) => {
      // Persist the retry beside its error so a caller can say whether anything
      // will still happen, instead of inferring it from elapsed time.
      await store.patch({
        ...(newlyPaused ? { settlementError: message } : {}),
        settlementProgress: {
          pausedAt: previous?.pausedAt ?? now,
          lastAttemptAt: now,
          attempts: Math.min((previous?.attempts ?? 0) + 1, 9_000),
          nextRetryAt: now + delay,
        },
      })
      await jobs.schedule("turn:observe", now + delay, {
        reservationID: current.budgetReservation?.reservationID,
        reservationDate: current.budgetReservation?.date,
        sessionID: current.sessionID,
        reason: "settlement-paused",
      })
    }).catch(() => {})
    if (newlyPaused) {
      if (!current.settlementError) {
        await this.options.delivery.count("settlement.paused").catch(() => {})
        logEvent("settlement.paused", {
          conversationID: this.options.conversationID,
          sessionID: current.sessionID,
        })
      }
      await this.options.delivery.event({ type: "error", message: `Settlement paused: ${message}` }).catch(() => {})
    }
  }

  /**
   * Close a turn that cannot settle, keeping its reservation for an operator.
   * Nothing polls it afterwards: the observation ends and idle-close reclaims the
   * container, which is what a permanently un-settleable turn must not hold.
   */
  private async closeStalledSettlement(state: ConversationState, message: string): Promise<void> {
    const now = Date.now()
    const progress = state.settlementProgress
    await this.options.store.patch({
      phase: "idle",
      runStartedAt: undefined,
      settlementError: message,
      turnRetry: undefined,
      // No observation follows a closed turn, so the record must say so rather
      // than let a caller keep waiting for a retry that cannot happen.
      settlementProgress: {
        pausedAt: progress?.pausedAt ?? now,
        lastAttemptAt: progress?.lastAttemptAt ?? now,
        attempts: progress?.attempts ?? 1,
        exhausted: true,
      },
      closedTurn: {
        at: now,
        reason: "settlement_expired",
        ...(state.sessionID ? { sessionID: state.sessionID } : {}),
      },
    })
    await this.options.delivery.count("settlement.expired").catch(() => {})
    logEvent("settlement.expired", {
      conversationID: this.options.conversationID,
      sessionID: state.sessionID,
      ...(state.runStartedAt ? { ageMs: Date.now() - state.runStartedAt } : {}),
    })
    await this.options.delivery.event({
      type: "error",
      message: "This turn could not be settled within an hour; its reservation is retained for an operator.",
    }).catch(() => {})
  }

  private async finishTurn(state: ConversationState, reply: string, failure: TurnFailure | undefined, evidence: TurnEvidence): Promise<void> {
    const run = () => this.settleTurn(state, reply, failure, evidence)
    if (!this.options.tracing) return run()
    return this.options.tracing.settle({
      "conversation.failed": Boolean(failure),
      ...(state.runStartedAt ? { "conversation.turn_ms": Date.now() - state.runStartedAt } : {}),
      "conversation.reply_chars": reply.length,
    }, run)
  }

  private async settleTurn(
    state: ConversationState,
    reply: string,
    failure: TurnFailure | undefined,
    { messages, reason }: TurnEvidence,
  ): Promise<void> {
    await this.options.store.advance("settling")
    const currentTurn = messages ? turnMessages(messages, state.turnBaseline) : []
    const terminalAssistant = currentTurn.filter((message) => message.type === "assistant").at(-1)
    // The output is done even when accounting cannot prove it yet. Record that
    // independently so a caller never has to read "running" as "no result".
    await this.recordTurnCompletion(state, failure ? "failed" : "completed", terminalAssistant?.id)
    if (state.budgetReservation?.dispatched) {
      const hasTerminalUsage = Boolean(messages && isSettled(messages, state.turnBaseline) &&
        terminalAssistant && typeof terminalAssistant.cost === "number" &&
        Number.isFinite(terminalAssistant.cost) && terminalAssistant.cost >= 0)
      if (!hasTerminalUsage) {
        if (failure) await this.reportTurnFailure(state, failure, await this.verifiedStop(state.turnID))
        await this.pauseSettlement("terminal current-turn assistant usage is unavailable; reservation retained")
        return
      }
    }
    if (messages) {
      try {
        await this.options.usage.recordContext(messages)
        // The stop may have been requested after this pump first read the turn.
        // A successful terminal usage replay also proves the runtime fence.
        if (state.turnID) await this.options.store.observeTurnStop(state.turnID).catch(() => {})
      } catch (error) {
        await this.pauseSettlement(`usage report failed: ${errorMessage(error)}`)
        return
      }
    } else if (state.budgetReservation) {
      await this.pauseSettlement("terminal usage context is unavailable; reservation retained")
      return
    }
    if (!await this.verifyWorkspace(state)) return
    const stopped = await this.verifiedStop(state.turnID)
    const publicReply = stopped ? "" : reply || (!failure ? "The run finished without a public answer. Send a follow-up to continue." : "")
    if (publicReply && this.options.finalReply) {
      const terminalID = messages ? turnMessages(messages, state.turnBaseline).filter(message => message.type === "assistant").at(-1)?.id : undefined
      await this.options.finalReply(state, publicReply, terminalID)
    }
    if (state.budgetReservation) {
      if (failure?.message === "turn timed out") {
        await this.pauseSettlement("turn timed out without terminal usage context; reservation retained")
        return
      }
      if (!(await this.options.releaseBudgetReservation(state.budgetReservation))) {
        await this.pauseSettlement("reservation release was not acknowledged; reservation retained")
        return
      }
    }
    await this.recordTurnOutcome(state, failure, stopped, reason)
    if (failure) await this.reportTurnFailure(state, failure, stopped)
    if (!this.options.finalReply && publicReply && publicReply !== state.lastSlackReply) {
      await this.options.delivery.toSlack({ type: "assistant", text: publicReply })
      await this.options.store.patch({ lastSlackReply: publicReply })
    }
    await this.options.delivery.event({ type: "settled", turnID: state.turnID })
    await this.archiveNativeWorkspace(failure)
    await mutateConversation(this.options, async ({ store, jobs }) => {
      const queued = (await store.get()).queue?.[0]
      await store.advance("idle")
      if (queued) await jobs.schedule(
        "admission:retry",
        Math.max(Date.now() + 1000, queued.nextAttemptAt ?? 0),
        { queueID: queued.id, reason: "turn-settled-queue-wake" },
      )
    })
    const reviewed = failure || !messages ? undefined : lastTurnPair(messages)
    if (reviewed) this.options.memoryReview?.(reviewed)
    this.recordTurnTelemetry(state, failure)
  }

  private async verifyWorkspace(state: ConversationState): Promise<boolean> {
    const { verify } = this.options.checkpoints
    if (!verify) return true
    try {
      if (await verify(state)) return true
    } catch {
      // Keep the original turn and hold until its durable revision can be verified.
    }
    await this.pauseSettlement("workspace revision is unverified; reservation retained")
    return false
  }

  private async archiveNativeWorkspace(failure?: TurnFailure): Promise<void> {
    if (!this.options.checkpoints.capture) return
    const saved = await this.options.checkpoints.capture()
    if (!saved && !failure) {
      await this.options.delivery.event({ type: "error", message: "workspace checkpoint failed; retrying in the background" })
    }
  }

  private async verifiedStop(turnID: string | undefined): Promise<boolean> {
    return turnID !== undefined && hasVerifiedStop(await this.options.store.getTurn(turnID))
  }

  private async reportTurnFailure(state: ConversationState, failure: TurnFailure, stopped: boolean): Promise<void> {
    const key = failureKey(failure)
    if (key === state.reportedError) return
    await this.options.delivery.event({ type: "error", message: failure.message, turnID: state.turnID }, { slack: !stopped })
    await this.options.store.patch({ reportedError: key, lastTurnError: stopped ? undefined : failure.message })
  }

  /** Count and emit the terminal turn event; nothing here can change settlement. */
  private recordTurnTelemetry(state: ConversationState, failure?: TurnFailure): void {
    void this.options.delivery.count(failure ? "turn.failed" : "turn.settled")
    const telemetry = {
      event: "turn.settled",
      conversationID: this.options.conversationID,
      sessionID: state.sessionID,
      turnID: state.budgetReservation?.reservationID,
      ...(state.runStartedAt ? { durationMs: Math.max(0, Date.now() - state.runStartedAt) } : {}),
      result: failure ? "failed" : "settled",
      reasonCode: failure ? "provider_failure" : "terminal_usage_acknowledged",
    } satisfies ConversationTelemetryInput
    if (this.options.telemetry) this.options.telemetry(telemetry)
    else emitConversationTelemetry(telemetry, undefined, this.options.tracing?.traceId)
  }

  /**
   * Record that this turn's output finished, before any accounting proof. It is
   * idempotent: a retry keeps the first completion time rather than moving it.
   */
  private async recordTurnCompletion(
    state: ConversationState,
    outcome: "completed" | "failed",
    assistantMessageID: string | undefined,
  ): Promise<void> {
    if (!state.turnID) return
    const recorded = state.turnCompletion
    const sameTurn = recorded?.turnID === state.turnID
    if (sameTurn && recorded.outcome === outcome && recorded.assistantMessageID === assistantMessageID) return
    await this.options.store.patch({
      turnCompletion: {
        turnID: state.turnID,
        at: sameTurn ? recorded.at : Date.now(),
        outcome,
        ...(state.sessionID ? { sessionID: state.sessionID } : {}),
        ...(assistantMessageID ? { assistantMessageID } : {}),
      },
    })
  }

  /**
   * Close the settled turn: clear the settlement marker and record the terminal
   * state. Terminal only after settlement succeeded, so a paused settlement
   * keeps the turn running and the hold held.
   */
  private async recordTurnOutcome(state: ConversationState, failure: TurnFailure | undefined, stopped: boolean,
    reason: TurnFailureReason = "execution_failed"): Promise<void> {
    await this.options.store.patch({
      settlementError: undefined,
      settlementProgress: undefined,
      turnRetry: undefined,
      ...(stopped ? { lastTurnError: undefined } : {}),
    })
    if (state.turnID) await this.options.store.settleTurnRecord(state.turnID, Boolean(failure), reason)
  }

  private async pollPermissions(sessionID: string, turnID: string | undefined, pending: PermissionSummary[]): Promise<void> {
    await this.options.store.syncPermissions(sessionID, pending.map((request) => request.id))
    const needingAnswer = await this.applyInspectionGrants(sessionID, turnID, pending)
    for (const request of needingAnswer) {
      try {
        const state = await this.options.store.get()
        const notification = state.permissionNotifications?.[request.id]
        if (state.sessionID !== sessionID || !notification || notification.sessionID !== sessionID ||
          notification.delivered || Date.now() < notification.nextAttemptAt) continue
        const attempts = Math.min(notification.attempts + 1, 32)
        const delay = Math.min(DELIVERY_RETRY_BASE_MS * 2 ** (attempts - 1), DELIVERY_RETRY_MAX_MS)
        // Persist the retry bound before external delivery. A lost acknowledgement
        // remains ambiguous; it can retry later, never claim exactly-once posting.
        if (!await this.options.store.updatePermissionNotification(request.id, sessionID, {
          attempts, nextAttemptAt: Date.now() + delay,
        })) continue
        await this.options.delivery.event(permissionEvent(request, turnID))
        await this.options.store.updatePermissionNotification(request.id, sessionID, { delivered: true, nextAttemptAt: 0 })
      } catch {
        await this.reportPermissionFailure()
      }
    }
  }

  private async applyInspectionGrants(sessionID: string, turnID: string | undefined, pending: PermissionSummary[]): Promise<PermissionSummary[]> {
    const control = this.options.controlPlane
    if (!turnID || !control.applyRepositoryInspectionGrant) return pending
    const applied = await Promise.all(pending.map(request => control.applyRepositoryInspectionGrant?.(sessionID, turnID, request).catch(() => false)))
    return pending.filter((_request, index) => !applied[index])
  }

  private async reportPermissionFailure(): Promise<void> {
    await this.options.delivery.count("permission.notification.failed").catch(() => {})
    logEvent("permission.notification.failed", { conversationID: this.options.conversationID })
    // Never send a connector's own failure through that connector or expose its
    // error body, which can contain credentials or request payloads.
    await this.options.delivery.event({
      type: "error", message: "Permission notification failed; retrying with backoff.",
    }, { slack: false }).catch(() => {})
  }

  private async pollQuestions(sessionID: string, forms: Form[]): Promise<void> {
    if (!forms.length || !this.options.delivery.slackBotToken()) return
    const state = await this.options.store.get()
    if (state.sessionID !== sessionID || !state.slack) return
    const key = this.options.conversationKey() ?? this.options.conversationID
    const pending = forms.filter((form) => !state.announcedForms?.includes(form.id))
    const saved = await this.options.storage.get<FormRetries>("slackFormRetries")
    const retries: FormRetries = {
      sessionID,
      forms: Object.fromEntries(Object.entries(saved?.sessionID === sessionID ? saved.forms : {})
        .filter(([id]) => pending.some((form) => form.id === id))),
    }
    await this.options.storage.put("slackFormRetries", retries)
    for (const form of pending) {
      const retry = retries.forms[form.id]
      if (retry && Date.now() < retry.nextAttemptAt) continue
      const text = `${describeForm(form)}\n${answerHint(form)}`
      const common = { key, requestID: form.id, channel: state.slack.channel, sessionID }
      const actions = formButtons(form).map((option) => ({
        type: "button", text: { type: "plain_text", text: option.text },
        ...(option.style ? { style: option.style } : {}), action_id: "form_answer",
        value: JSON.stringify({ ...common, ...JSON.parse(option.value) }),
      })).filter((action) => action.value.length <= 2000)
      const blocks: Record<string, unknown>[] = [
        { type: "section", text: { type: "mrkdwn", text: text.slice(0, 2800) } },
        ...actions.map((action) => ({ type: "actions", elements: [action] })),
        { type: "actions", elements: [{ type: "button", text: { type: "plain_text", text: "Skip question" },
          action_id: "form_cancel", value: JSON.stringify(common) }] },
      ]
      try {
        await this.options.delivery.slack("chat.postMessage", {
          channel: state.slack.channel, text,
          ...(state.slack.replyTs ? { thread_ts: state.slack.replyTs } : {}), blocks,
        })
      } catch (error) {
        const attempts = Math.min((retry?.attempts ?? 0) + 1, 32)
        const delay = Math.min(DELIVERY_RETRY_BASE_MS * 2 ** (attempts - 1), DELIVERY_RETRY_MAX_MS)
        retries.forms[form.id] = { attempts, nextAttemptAt: Date.now() + delay }
        await this.options.storage.put("slackFormRetries", retries)
        await this.reportQuestionFailure(error)
        continue
      }
      const current = await this.options.store.get()
      if (current.sessionID === sessionID) {
        await this.options.store.patch({ announcedForms: [...(current.announcedForms ?? []), form.id].slice(-100) })
      }
    }
  }

  private async reportQuestionFailure(error: unknown): Promise<void> {
    await this.options.delivery.count("slack.form.failed").catch(() => {})
    logEvent("slack.form.failed", { conversationID: this.options.conversationID })
    // The failing Slack connector must not also handle its own failure event.
    await this.options.delivery.event({
      type: "error", message: `Slack question delivery failed; retrying with backoff: ${errorMessage(error)}`,
    }, { slack: false }).catch(() => {})
  }
}

/** The Slack permission card mirrors Work's advertised options, which need the turn. */
function permissionEvent(request: PermissionSummary, turnID: string | undefined): ConversationEvent {
  return {
    type: "permission", requestID: request.id, action: request.action, resources: request.resources,
    ...(turnID ? { turnID } : {}),
  }
}

/** A dispatched turn older than the stall ceiling can never produce its outcome. */
function stalledSettlement(state: ConversationState): boolean {
  if (state.budgetReservation?.dispatched !== true) return false
  const started = state.runStartedAt
  if (typeof started !== "number" || !Number.isFinite(started) || started <= 0) return false
  return Date.now() - started > STALLED_SETTLEMENT_MS
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message
  try { return JSON.stringify(error) } catch { return String(error) }
}
