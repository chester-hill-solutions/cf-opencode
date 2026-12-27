import type { makeClient, ContainerPort } from "../opencode"
import {
  ConversationStore,
  type BudgetReservation,
  type ConversationState,
  type KeyValueStorage,
} from "../state"
import {
  isSettled,
  lastTurnPair,
  observeTurnMessages,
  turnMessages,
  type MessageInfo,
  type TurnFailure,
} from "../messages"
import type { ConversationEvent } from "../events"
import type { ConversationUsage } from "./usage"
import { errorMessage, mutateConversation, type ConversationTransactionStorage } from "./mutation"
import type { AdmissionJobs } from "./admissions"
import type { HarnessSettings } from "../settings"
import type { Form } from "../slack-forms"
import { logEvent } from "../log"
import { emitConversationTelemetry, type ConversationTelemetryInput } from "./telemetry"
import { ConversationTurnRetry } from "./turn-retry"
import type { RepositoryPermissionSummary } from "../repository-inspection"
import { turnExecutionBackend as backend } from "../blood/api-turn-execution"
import type { TurnExecutionContinuationJson, TurnExecutionFailurePlanJson, TurnExecutionSettlePreludeJson } from "../blood/api-turn-execution"
import type { ConversationJobKind } from "./job-descriptors"
import type { TurnFailureReason } from "../turns"
import { sessionStreamReader, streamReservation, type SessionPoll } from "./session-observation"

export type Observation = { messages: MessageInfo[]; reply: string; settled: boolean; failure: TurnFailure | undefined }

export type PermissionSummary = RepositoryPermissionSummary

type PollObservation = Observation & {
  pending: PermissionSummary[] | undefined
  questions: Form[]
  toolActivityAt: number | undefined
}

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

const CONSTANTS = backend.turnExecutionConstants()

type FormRetries = { sessionID: string; forms: Record<string, { attempts: number; nextAttemptAt: number }> }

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
  private get observeTimeout(): number { return this.options.observeTimeoutMs ?? CONSTANTS.observeTimeoutMs }
  get isPumping(): boolean { return this.pumpStartedAt !== undefined }
  get currentStreamState(): string { return this.streamState }
  get observedEvents(): ReadonlyMap<string, number> { return new Map(this.seenEvents) }

  async startStream(sessionID: string): Promise<void> {
    const openStream = this.options.runtime.openStream
    if (!backend.turnExecutionStreamStartGate({
      hasOwner: this.streamOwner !== undefined,
      hasOpenStream: openStream !== undefined,
    }) || !openStream) return
    const owner: StreamOwner = {
      token: ++this.nextStreamToken,
      sessionID,
      controller: new AbortController(),
      cancelled: false,
      flight: Promise.resolve(),
    }
    this.streamOwner = owner
    this.streaming = true
    owner.flight = this.runStream(owner, openStream)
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
      new Promise<boolean>((resolve) => {
        timeout = setTimeout(() => resolve(false), CONSTANTS.streamStopWaitMs)
      }),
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
    const timeout = setTimeout(() => owner.controller.abort(), CONSTANTS.streamTimeoutMs)
    try {
      const reader = await this.openStreamReader(owner, openStream)
      if (!reader) return
      owner.reader = reader
      const readChunk = sessionStreamReader(reader, this.options.storage, () => this.owns(owner),
        message => this.recordStreamEvent(owner, message))
      while (!await readChunk()) {
        if (!this.owns(owner)) break
      }
    } catch (error) {
      if (this.owns(owner)) this.streamState = errorMessage(error)
    } finally {
      clearTimeout(timeout)
      await this.finishStream(owner)
    }
  }

  private async openStreamReader(
    owner: StreamOwner,
    openStream: NonNullable<ConversationTurnExecutionOptions["runtime"]["openStream"]>,
  ) {
    const settings = await this.options.settings().catch(() => undefined)
    if (!backend.turnExecutionStreamSettingsGate({
      owned: this.owns(owner),
      settingsPresent: settings !== undefined,
      streaming: Boolean(settings?.streaming),
    })) return undefined
    const response = await openStream((port) => port.fetch("http://container/api/event", {
      headers: { accept: "text/event-stream" },
      signal: owner.controller.signal,
    }))
    if (!this.owns(owner)) {
      await response.body?.cancel().catch(() => {})
      return undefined
    }
    const statePlan = backend.turnExecutionStreamState({
      ok: response.ok, hasBody: Boolean(response.body), status: response.status,
    })
    this.streamState = statePlan.state
    if (statePlan.state !== "opened" || !response.body) return undefined
    return response.body.getReader()
  }

  private recordStreamEvent(owner: StreamOwner, message: { event?: string; data?: string }): (() => void) | undefined {
    const plan = backend.turnExecutionStreamEvent({
      event: message.event ?? "",
      data: message.data ?? "",
      owned: this.owns(owner),
      sessionID: owner.sessionID,
      seen: Object.fromEntries(this.seenEvents),
    })
    if (!plan.record) return undefined
    this.seenEvents.set(plan.name, plan.count)
    if (plan.pump) return () => this.options.waitUntil(this.pumpOnce())
    if (plan.usageRefresh && this.owns(owner)) {
      return () => this.options.waitUntil(this.options.usage.refresh(owner.sessionID).catch(() => {}))
    }
    return undefined
  }

  private async finishStream(owner: StreamOwner): Promise<void> {
    if (this.streamOwner !== owner) return
    this.streamOwner = undefined
    this.streaming = false
    if (owner.cancelled) return
    const state = { budgetReservation: await streamReservation(this.options.storage, this.options.store) }
    const plan = backend.turnExecutionStreamEndPlan({
      state, sessionID: owner.sessionID, now: Date.now(),
    })
    if (!plan.schedule || !plan.kind || plan.at === null || !plan.payload) return
    await this.jobs.schedule(plan.kind as ConversationJobKind, plan.at, plan.payload)
  }

  /** One poll: deliver new assistant text, permissions, settle + checkpoint. */
  async pumpOnce(): Promise<boolean> {
    const latch = backend.turnExecutionPumpLatch({ startedAt: this.pumpStartedAt ?? null, now: Date.now() })
    if (latch.blocked) return false
    if (latch.expired && latch.counter) void this.options.delivery.count(latch.counter).catch(() => {})
    if (this.options.guards.recovering()) return false
    const token = this.beginPump()
    try {
      return await this.runPump()
    } finally {
      this.endPump(token)
    }
  }

  private async runPump(): Promise<boolean> {
    if (await this.options.guards.hasPendingUpgrade()) return false
    const state = await this.options.store.get()
    const phase = backend.turnExecutionPumpPhase({ state })
    if (phase.action === "advance-idle") {
      await this.options.store.advance("idle")
      return true
    }
    if (phase.action !== "observe") return true
    return this.pumpState(state)
  }

  private async pumpState(state: ConversationState): Promise<boolean> {
    const sessionID = state.sessionID ?? ""
    const resumed = await this.retry.resume(state)
    if (!resumed) return false
    const observed = await this.observe(state, sessionID, resumed.baseline)
    this.recordToolActivity(state, sessionID, observed)
    await this.observeRequestedStop(state.turnID, sessionID)
    const plan = backend.turnExecutionPumpContinuation({
      state,
      observed: {
        reply: observed.reply,
        settled: observed.settled,
        failurePresent: observed.failure !== undefined,
        pending: observed.pending ?? null,
      },
    })
    const continueObservation = () => this.finishObservation(state, sessionID, observed, plan)
    if (plan.terminal && this.options.terminalFence) return this.options.terminalFence(state, continueObservation)
    return continueObservation()
  }

  private recordToolActivity(
    state: ConversationState,
    sessionID: string,
    observed: { settled: boolean; failure: TurnFailure | undefined; toolActivityAt?: number },
  ): void {
    const observeTool = backend.turnExecutionObserveToolGate({
      state,
      sessionID,
      settled: observed.settled,
      failurePresent: observed.failure !== undefined,
      toolActivityPresent: observed.toolActivityAt !== undefined,
    })
    if (!observeTool || observed.toolActivityAt === undefined || !state.turnID) return
    this.options.waitUntil(
      this.options.store.observeToolActivity(state.turnID, sessionID, observed.toolActivityAt).catch(() => false),
    )
  }

  private async finishObservation(
    state: ConversationState,
    sessionID: string,
    observed: PollObservation,
    plan: TurnExecutionContinuationJson,
  ): Promise<boolean> {
    if (plan.emitAssistant && plan.event && plan.patch) {
      await this.options.delivery.event({ type: "assistant", text: observed.reply, turnID: state.turnID }, { slack: false })
      await this.options.store.patch(plan.patch as Partial<ConversationState>)
    }
    // An unavailable list is not an empty authoritative snapshot.
    if (plan.pollPermissions) {
      await this.pollPermissions(sessionID, state.turnID, observed.pending ?? [])
        .catch(() => this.reportPermissionFailure())
    }
    // Connector delivery and its bookkeeping must never prevent accounting.
    await this.pollQuestions(sessionID, observed.questions).catch((error) => this.reportQuestionFailure(error))
    if (plan.terminal) {
      return this.completeOrRetry(state, observed.reply, observed.failure, observed.messages)
    }
    return false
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
  ): Promise<PollObservation> {
    const wantsForms = backend.turnExecutionObserveSlackGate({ slack: state.slack ?? null })
    const [messages, pending, questions] = await Promise.all([
      this.readContext(sessionID, "context"),
      this.options.runtime.withClient((client) =>
        client.permission.list({ sessionID }, { signal: AbortSignal.timeout(this.observeTimeout) }),
      true, "permission").catch(() => undefined),
      wantsForms
        ? this.options.controlPlane.pendingForms(sessionID).catch(() => [] as Form[])
        : Promise.resolve([] as Form[]),
    ])
    const values = observeTurnMessages(messages, {
      baseline: baseline ?? null,
      runStartedAt: state.runStartedAt,
    })
    const { reply, settled, failure, toolActivityAt } = values
    const observation = { messages, pending, questions, reply, settled, failure, toolActivityAt }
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
      if (!backend.turnExecutionRequestedStopGate({ turnID, turn: turn ?? null })) return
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

  async finishTimedOutTurn(state: ConversationState, reply: string, failure: TurnFailure): Promise<void> {
    await this.finishTurn(state, reply, failure, { reason: "turn_timed_out" })
  }

  async pauseSettlement(message: string): Promise<void> {
    const current = await this.options.store.get()
    if (backend.turnExecutionStalledSettlement({ state: current, now: Date.now() })) {
      await this.closeStalledSettlement(current, message)
      return
    }
    const plan = backend.turnExecutionPausePlan({
      state: current,
      conversationID: this.options.conversationID,
      message,
      now: Date.now(),
    })
    await mutateConversation(this.options, async ({ store, jobs }) => {
      await store.patch(plan.patch as Partial<ConversationState>)
      await jobs.schedule(plan.job.kind as ConversationJobKind, plan.job.at, plan.job.payload)
    }).catch(() => {})
    if (plan.newlyPaused) {
      if (plan.count) await this.options.delivery.count(plan.count).catch(() => {})
      if (plan.log) logEvent(plan.log.event, { conversationID: this.options.conversationID, sessionID: current.sessionID })
      if (plan.event) await this.options.delivery.event(plan.event as ConversationEvent).catch(() => {})
    }
  }

  /**
   * Close a turn that cannot settle, keeping its reservation for an operator.
   * Nothing polls it afterwards: the observation ends and idle-close reclaims the
   * container, which is what a permanently un-settleable turn must not hold.
   */
  private async closeStalledSettlement(state: ConversationState, message: string): Promise<void> {
    const plan = backend.turnExecutionStalledClosePlan({
      state,
      conversationID: this.options.conversationID,
      message,
      now: Date.now(),
    })
    await this.options.store.patch(plan.patch as Partial<ConversationState>)
    await this.options.delivery.count(plan.counter).catch(() => {})
    logEvent(plan.log.event, plan.log.fields)
    await this.options.delivery.event(plan.event as ConversationEvent).catch(() => {})
  }

  private async finishTurn(state: ConversationState, reply: string, failure: TurnFailure | undefined, evidence: TurnEvidence): Promise<void> {
    const run = () => this.settleTurn(state, reply, failure, evidence)
    if (!this.options.tracing) return run()
    const attributes = backend.turnExecutionFinishTracePlan({
      conversationKey: null,
      state,
      failurePresent: failure !== undefined,
      reply,
      now: Date.now(),
    })
    const { "conversation.key": _key, ...safeAttributes } = attributes
    return this.options.tracing.settle(safeAttributes, run)
  }

  private async settleTurn(
    state: ConversationState,
    reply: string,
    failure: TurnFailure | undefined,
    { messages, reason }: TurnEvidence,
  ): Promise<void> {
    await this.options.store.advance("settling")
    const currentTurn = messages ? turnMessages(messages, state.turnBaseline) : []
    const settled = messages ? isSettled(messages, state.turnBaseline) : false
    const prelude = backend.turnExecutionSettlePrelude({
      state,
      currentTurn,
      messagesPresent: Boolean(messages),
      settled,
      failurePresent: failure !== undefined,
      now: Date.now(),
    })
    if (prelude.completionPatchPresent && prelude.completionPatch) {
      await this.options.store.patch(prelude.completionPatch as Partial<ConversationState>)
    }
    if (!await this.continueSettlementAccounting(state, failure, messages, prelude)) return
    if (!await this.verifyWorkspace(state)) return
    const stopped = await this.verifiedStop(state.turnID)
    const publicReply = await this.publishSettlementReply({
      state, reply, failure, stopped, terminalID: prelude.terminalAssistantID ?? undefined,
    })
    if (!await this.releaseSettlementBudget(state, failure)) return
    await this.recordSettlementOutcome({ state, failure, stopped, publicReply, messages, reason })
  }

  private async continueSettlementAccounting(
    state: ConversationState,
    failure: TurnFailure | undefined,
    messages: MessageInfo[] | undefined,
    prelude: TurnExecutionSettlePreludeJson,
  ): Promise<boolean> {
    if (prelude.pauseTerminalUsage) {
      if (failure && prelude.reportFailureBeforePause) {
        await this.reportTurnFailure(state, failure, await this.verifiedStop(state.turnID))
      }
      await this.pauseSettlement(prelude.pauseMessage ?? "")
      return false
    }
    if (messages) {
      try {
        await this.options.usage.recordContext(messages)
        // The stop may have been requested after this pump first read the turn.
        // A successful terminal usage replay also proves the runtime fence.
        if (state.turnID) await this.options.store.observeTurnStop(state.turnID).catch(() => {})
      } catch (error) {
        const plan = backend.turnExecutionUsageFailureMessage({ error: errorMessage(error) })
        await this.pauseSettlement(plan.message)
        return false
      }
      return true
    }
    if (prelude.pauseNoContext) {
      await this.pauseSettlement(prelude.pauseMessage ?? "")
      return false
    }
    return true
  }

  private async publishSettlementReply(input: {
    state: ConversationState; reply: string; failure: TurnFailure | undefined; stopped: boolean; terminalID: string | undefined
  }): Promise<string> {
    const { state, reply, failure, stopped, terminalID } = input
    const publicReply = backend.turnExecutionPublicReply({
      stopped, reply, failurePresent: failure !== undefined,
    }).publicReply
    if (publicReply && this.options.finalReply) {
      await this.options.finalReply(state, publicReply, terminalID)
    }
    return publicReply
  }

  private async releaseSettlementBudget(
    state: ConversationState,
    failure: TurnFailure | undefined,
  ): Promise<boolean> {
    const release = backend.turnExecutionBudgetReleaseGate({
      state, failureMessage: failure?.message ?? null,
    })
    if (release.action === "pause") {
      await this.pauseSettlement(release.pauseMessage ?? "")
      return false
    }
    if (release.action !== "release" || !state.budgetReservation) return true
    if (await this.options.releaseBudgetReservation(state.budgetReservation)) return true
    await this.pauseSettlement(CONSTANTS.messageReleaseUnacknowledged)
    return false
  }

  private async recordSettlementOutcome(input: {
    reason: TurnFailureReason | undefined
    state: ConversationState; failure: TurnFailure | undefined; stopped: boolean; publicReply: string; messages: MessageInfo[] | undefined
  }): Promise<void> {
    const { state, failure, stopped, publicReply, messages } = input
    const outcome = backend.turnExecutionOutcomePlan({
      state, failurePresent: failure !== undefined, stopped,
    })
    await this.options.store.patch(outcome.patch as Partial<ConversationState>)
    if (outcome.settleTurnRecord && state.turnID) {
      await this.options.store.settleTurnRecord(state.turnID, outcome.failed, input.reason ?? "execution_failed")
    }
    if (failure) await this.reportTurnFailure(state, failure, stopped)
    await this.deliverSlackReply(state, publicReply)
    const settledEvent = backend.turnExecutionSettledEvent({ state })
    await this.options.delivery.event(settledEvent as ConversationEvent)
    await this.archiveNativeWorkspace(failure)
    await this.wakeQueuedTurn()
    this.reviewCompletedMemory(failure, messages)
    this.recordTurnTelemetry(state, failure)
  }

  private async deliverSlackReply(state: ConversationState, publicReply: string): Promise<void> {
    const plan = backend.turnExecutionSlackReplyPlan({
      state, hasFinalReply: Boolean(this.options.finalReply), publicReply,
    })
    if (!plan.send || !plan.event || !plan.patch) return
    await this.options.delivery.toSlack(plan.event as ConversationEvent)
    await this.options.store.patch(plan.patch as Partial<ConversationState>)
  }

  private async wakeQueuedTurn(): Promise<void> {
    await mutateConversation(this.options, async ({ store, jobs }) => {
      const queued = (await store.get()).queue?.[0]
      await store.advance("idle")
      const wake = backend.turnExecutionQueueWakePlan({ queued: queued ?? null, now: Date.now() })
      if (!wake.schedule || !wake.kind || wake.at === null || !wake.payload) return
      await jobs.schedule(wake.kind as ConversationJobKind, wake.at, wake.payload)
    })
  }

  private reviewCompletedMemory(failure: TurnFailure | undefined, messages: MessageInfo[] | undefined): void {
    const review = backend.turnExecutionMemoryReviewGate({
      failurePresent: failure !== undefined, messagesPresent: Boolean(messages),
    })
    if (!review || !messages) return
    const reviewed = lastTurnPair(messages)
    if (reviewed) this.options.memoryReview?.(reviewed)
  }

  private async verifyWorkspace(state: ConversationState): Promise<boolean> {
    const { verify } = this.options.checkpoints
    if (!verify) return true
    try {
      if (await verify(state)) return true
    } catch {
      // Keep the original turn and hold until its durable revision can be verified.
    }
    await this.pauseSettlement(CONSTANTS.messageWorkspaceUnverified)
    return false
  }

  private async archiveNativeWorkspace(failure?: TurnFailure): Promise<void> {
    if (!this.options.checkpoints.capture) return
    const saved = await this.options.checkpoints.capture()
    const plan = backend.turnExecutionArchiveEventPlan({
      saved: Boolean(saved), failurePresent: failure !== undefined,
    })
    if (plan.event) await this.options.delivery.event(plan.event as ConversationEvent)
  }

  private async verifiedStop(turnID: string | undefined): Promise<boolean> {
    if (turnID === undefined) {
      return backend.turnExecutionVerifiedStop({ turnID: null, turn: null })
    }
    const turn = await this.options.store.getTurn(turnID)
    return backend.turnExecutionVerifiedStop({ turnID, turn: turn ?? null })
  }

  private async reportTurnFailure(state: ConversationState, failure: TurnFailure, stopped: boolean): Promise<void> {
    const plan = backend.turnExecutionReportFailurePlan({ state, failure, stopped })
    if (plan.skip || !plan.event || !plan.eventOptions || !plan.patch) return
    await this.options.delivery.event(plan.event as ConversationEvent, plan.eventOptions)
    await this.options.store.patch(plan.patch as Partial<ConversationState>)
  }

  /** Count and emit the terminal turn event; nothing here can change settlement. */
  private recordTurnTelemetry(state: ConversationState, failure?: TurnFailure): void {
    const plan = backend.turnExecutionTelemetryPlan({
      state,
      conversationID: this.options.conversationID,
      failurePresent: failure !== undefined,
      now: Date.now(),
    })
    void this.options.delivery.count(plan.counter)
    const telemetry: ConversationTelemetryInput = { ...plan.telemetry, event: "turn.settled" }
    if (this.options.telemetry) this.options.telemetry(telemetry)
    else emitConversationTelemetry(telemetry, undefined, this.options.tracing?.traceId)
  }

  private async pollPermissions(sessionID: string, turnID: string | undefined, pending: PermissionSummary[]): Promise<void> {
    const ids = backend.turnExecutionPermissionIds({ pending })
    await this.options.store.syncPermissions(sessionID, ids)
    const needingAnswer = await this.applyInspectionGrants(sessionID, turnID, pending)
    for (const request of needingAnswer) {
      try {
        const state = await this.options.store.get()
        const plan = backend.turnExecutionPermissionNotificationPlan({
          state,
          sessionID,
          request,
          turnID: turnID ?? null,
          now: Date.now(),
        })
        if (plan.action !== "send" || !plan.update || !plan.event || !plan.updateDelivered) continue
        // Persist the retry bound before external delivery. A lost acknowledgement
        // remains ambiguous; it can retry later, never claim exactly-once posting.
        if (!await this.options.store.updatePermissionNotification(request.id, sessionID, plan.update)) continue
        await this.options.delivery.event(plan.event as ConversationEvent)
        await this.options.store.updatePermissionNotification(request.id, sessionID, plan.updateDelivered)
      } catch {
        await this.reportPermissionFailure()
      }
    }
  }

  private async applyInspectionGrants(sessionID: string, turnID: string | undefined, pending: PermissionSummary[]): Promise<PermissionSummary[]> {
    const control = this.options.controlPlane
    const apply = control.applyRepositoryInspectionGrant
    if (!turnID || !apply) return pending
    if (!backend.turnExecutionInspectionGrantGate({ turnID, hasApply: true })) return pending
    const applied = await Promise.all(pending.map((request) =>
      apply.call(control, sessionID, turnID, request).catch(() => false)))
    const remaining = backend.turnExecutionInspectionRemaining({
      applied: applied.map(Boolean), pendingLength: pending.length,
    })
    return remaining
      .map((index) => pending[index])
      .filter((request): request is PermissionSummary => request !== undefined)
  }

  private async reportPermissionFailure(): Promise<void> {
    // Never send a connector's own failure through that connector or expose its
    // error body, which can contain credentials or request payloads.
    await this.emitFailurePlan(
      backend.turnExecutionPermissionFailurePlan({ conversationID: this.options.conversationID }),
    )
  }

  private async emitFailurePlan(plan: TurnExecutionFailurePlanJson): Promise<void> {
    await this.options.delivery.count(plan.counter).catch(() => {})
    logEvent(plan.log.event, plan.log.fields)
    await this.options.delivery.event(plan.event as ConversationEvent, plan.eventOptions).catch(() => {})
  }

  private async pollQuestions(sessionID: string, forms: Form[]): Promise<void> {
    const precheck = backend.turnExecutionQuestionPrecheck({
      formCount: forms.length,
      token: forms.length > 0 ? (this.options.delivery.slackBotToken() ?? null) : null,
    })
    if (!precheck) return
    const state = await this.options.store.get()
    if (!backend.turnExecutionQuestionStateGate({ state, sessionID })) return
    const key = this.options.conversationKey() ?? this.options.conversationID
    const saved = await this.options.storage.get<FormRetries>("slackFormRetries")
    const prepared = backend.turnExecutionQuestionPrepare({
      state, sessionID, forms, saved: saved ?? null,
    })
    const retries: FormRetries = prepared.retries
    const pending = prepared.pendingIndices
      .map((index) => forms[index])
      .filter((form): form is Form => form !== undefined)
    await this.options.storage.put("slackFormRetries", retries)
    for (const form of pending) {
      await this.deliverQuestionForm({ state, sessionID, key, form, retries })
    }
  }

  private async deliverQuestionForm(input: {
    state: ConversationState; sessionID: string; key: string; form: Form; retries: FormRetries
  }): Promise<void> {
    const { state, sessionID, key, form, retries } = input
    const retry = retries.forms[form.id]
    const post = backend.turnExecutionQuestionPostPlan({
      form, state, key, sessionID, retry: retry ?? null, now: Date.now(),
    })
    if (post.skip || !post.method || !post.body) return
    try {
      await this.options.delivery.slack(post.method, post.body)
    } catch (error) {
      const failed = backend.turnExecutionQuestionRetryPlan({ retry: retry ?? null, now: Date.now() })
      retries.forms[form.id] = failed.retry
      await this.options.storage.put("slackFormRetries", retries)
      await this.reportQuestionFailure(error)
      return
    }
    const current = await this.options.store.get()
    const announced = backend.turnExecutionQuestionAnnouncedPlan({
      state: current, sessionID, formID: form.id,
    })
    if (announced.patchPresent && announced.patch) {
      await this.options.store.patch(announced.patch as Partial<ConversationState>)
    }
  }

  private async reportQuestionFailure(error: unknown): Promise<void> {
    // The failing Slack connector must not also handle its own failure event.
    const plan = backend.turnExecutionQuestionFailurePlan({
      conversationID: this.options.conversationID,
      error: errorMessage(error),
    })
    await this.emitFailurePlan({ ...plan, log: { ...plan.log, fields: { conversationID: this.options.conversationID } } })
  }
}
