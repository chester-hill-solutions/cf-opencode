import { conversationAdmissionsBackend } from "../blood/api-conversation-admissions"
import { conversationAdmissionRuntimeBackend } from "../blood/api-conversation-admission-runtime"
import type { AdmissionSlackPostJson, AdmissionTelemetryJson } from "../blood/api-conversation-admissions"
import { ConversationStore, type KeyValueStorage, type BudgetReservation, type ConversationPhase, type ConversationState, type QueueEnqueueResult, type QueuedMessage, type SlackTarget } from "../state"
import type { ConversationBudgetReservations, BudgetReservationResult } from "./budget-reservations"
import type { ConversationJobKind, ConversationJobPayload } from "./job-descriptors"
import { mutateConversation, type ConversationMutation, type ConversationTransactionStorage } from "./mutation"
import { errorMessage } from "./error-message"
import type { HarnessSettings } from "../settings"
import { dispatchDeadlinePolicy } from "./turn-deadline-clock"
import type { ConversationEvent } from "../events"
import { isCapacityRejection, queueCapacity } from "../queue"
import type { AdmissionFailure, TurnRecord } from "../turns"
import { TurnModelUnavailable } from "../turn-model"
import { emitConversationTelemetry, type ConversationTelemetrySink } from "./telemetry"
import { WorkspaceRevisionBlocked, type WorkspaceRevisionBlock, type WorkspaceRevisionTurn } from "../workspace-revision"
import type { SlackNoticeBlocks } from "../slack-notices"
import type { AdmissionRecovery } from "../recovery"
import type { AutomationBlock, AutomationQueueOwner } from "../conversation-state"
import type { WorkOrder } from "../work-order"
import type { DelegationRecord } from "../delegation-ledger"
import { queuedSource, type StartupSource } from "./startup-context"
import type { QuotaAdmissionCheck } from "../tenancy-quota-integration"
import { blockQueuedQuota, retryQueuedQuotaUnavailable, type QueuedQuotaHost } from "./admission-quota"
import { acceptedPatch, awaitingAcceptance, ownsDispatchNotice, untrackedDispatch, type AcceptedDispatch } from "./admission-bookkeeping"
export { ownsDispatchNotice, type AcceptedDispatch } from "./admission-bookkeeping"

const POLL_MS = 2000

/** Everything one queued admission can answer with, including turn identity. */
export type QueueAdmissionOutcome =
  | (Extract<QueueEnqueueResult, { kind: "enqueued" }> & { duplicate?: boolean; turn?: TurnRecord })
  | { kind: "replayed"; turn: TurnRecord }
  | { kind: "conflict"; turnID: string }
  | { kind: "expired" }
  | Extract<QueueEnqueueResult, { kind: "queue_full" | "admission_in_progress" }>
  | { kind: "unavailable"; message: string }

/** Limits fixed before the transaction so every branch answers the same way. */
interface EnqueuePlan {
  nextAttemptAt: number
  queueLimit: number
}

interface EnqueueOptions {
  branchBindingID?: string
  replace?: boolean
  idempotencyKey?: string
  turn?: TurnRecord
  workOrder?: WorkOrder
  delegation?: DelegationRecord
  automation?: AutomationQueueOwner
}

type QueuedSession = { sessionID: string; baseline: string | undefined; revision?: WorkspaceRevisionTurn; model?: string }

/** What durable authority proves about one persisted budget hold attempt. */
interface BudgetAttempt {
  disposition: "committed" | "not-started" | "failed" | "unknown"
  /** Local hold still owned when the attempt is committed or unresolved. */
  retained?: BudgetReservation
  /** Operator-facing recovery boundary; never a promise that the attempt can be replayed. */
  detail: string
}

export function isBusyPhase(phase: ConversationPhase | undefined): boolean {
  return conversationAdmissionsBackend.admissionIsBusyPhase({ phase })
}


export interface AdmissionJobs {
  schedule(kind: ConversationJobKind, at: number, payload?: Omit<ConversationJobPayload, "epoch" | "dueAt">): Promise<void>
}

type AdmissionMutation = ConversationMutation<AdmissionJobs>

export interface ConversationAdmissionsOptions {
  conversationID?: string
  queueLimit?: number
  telemetry?: ConversationTelemetrySink
  storage: ConversationTransactionStorage
  store: ConversationStore
  budgetReservations: ConversationBudgetReservations
  quota?: {
    pendingStop?(): Promise<boolean>
    preflight(): Promise<QuotaAdmissionCheck | { kind: "skipped" }>
  }
  session: {
    ensure(text: string, transport: "http" | "slack", slack?: SlackTarget, requestedModel?: string): Promise<string>
    baseline(sessionID: string): Promise<string | undefined>
    resumeRevision(sessionID: string): Promise<string>
  }
  verifyRevision(revision: WorkspaceRevisionTurn): Promise<void>
  automation?: {
    verify(owner: AutomationQueueOwner): Promise<"scope_changed" | "repository_unavailable" | null>
    scopeMatches(owner: AutomationQueueOwner): Promise<boolean>
    blockOwned(runID: string, reason: AutomationBlock): Promise<void>
  }
  recovery: AdmissionRecovery
  jobs(storage: KeyValueStorage): AdmissionJobs
  prompt(sessionID: string, text: string, operationID: string, source: StartupSource, reservationDate?: string): Promise<void>
  settings(): Promise<Pick<HarnessSettings, "streaming"> & Partial<Pick<HarnessSettings, "turnDeadline" | "turnDeadlineAgent">>>
  delivery: {
    event(event: ConversationEvent, options?: { slack?: boolean; slackOwner?: (state: ConversationState) => boolean }): Promise<void>
    postChunked(channel: string, text: string, threadTs?: string, blocks?: SlackNoticeBlocks): Promise<void>
    count(name: string): Promise<void>
  }
  startStream(sessionID: string): Promise<void>
  waitUntil(promise: Promise<unknown>): void
  runtimeGeneration?(): string | undefined
}

/** Owns local admission state, queue retry, and accepted-turn transition bookkeeping. */
export class ConversationAdmissions {
  private admissionTail: Promise<unknown> = Promise.resolve()
  private admitting = false
  private currentGeneration = 0
  get generation(): number { return this.currentGeneration }
  private currentClaim(owner?: AcceptedDispatch): boolean {
    return owner?.generation === undefined || owner.generation === this.generation
  }
  private readonly host: AdmissionMutation
  private readonly quotaHost: QueuedQuotaHost
  constructor(private readonly options: ConversationAdmissionsOptions) {
    this.host = { store: options.store, storage: options.storage, jobs: options.jobs(options.storage) }
    this.quotaHost = {
      reschedule: (item, at, updates, reason) => this.scheduleQueuedRetry(item, at, updates, reason),
      clearAdmitting: () => { this.admitting = false },
    }
  }
  private emitLifecycle(input: Parameters<typeof emitConversationTelemetry>[0]): void {
    emitConversationTelemetry({ ...input, conversationID: this.options.conversationID }, this.options.telemetry)
  }

  /** Route Blood telemetry descriptors through literal event wiring kept visible to the static check. */
  private emitTelemetry(telemetry: AdmissionTelemetryJson): void {
    switch (telemetry.event) {
      case "admission.started": this.emitLifecycle({ ...telemetry, event: "admission.started" }); break
      case "admission.settled": this.emitLifecycle({ ...telemetry, event: "admission.settled" }); break
      case "queue.enqueued": this.emitLifecycle({ ...telemetry, event: "queue.enqueued" }); break
      case "queue.capacity": this.emitLifecycle({ ...telemetry, event: "queue.capacity" }); break
      case "queue.failed": this.emitLifecycle({ ...telemetry, event: "queue.failed" }); break
      case "queue.dispatch_ambiguous": this.emitLifecycle({ ...telemetry, event: "queue.dispatch_ambiguous" }); break
      case "queue.drained": this.emitLifecycle({ ...telemetry, event: "queue.drained" }); break
      case "turn.started": this.emitLifecycle({ ...telemetry, event: "turn.started" }); break
      case "turn.start.failed": this.emitLifecycle({ ...telemetry, event: "turn.start.failed" }); break
    }
  }

  get active(): boolean {
    return this.admitting
  }

  finishLocal(): void {
    this.admitting = false
  }

  withLock<T>(task: () => Promise<T>): Promise<T> {
    const run = this.admissionTail.then(task, task)
    this.admissionTail = run.then(() => undefined, () => undefined)
    return run
  }

  claim(accept?: (scope: AdmissionMutation) => Promise<boolean>): Promise<boolean> {
    return this.withLock(async () => {
      let claimed = false
      let telemetry: AdmissionTelemetryJson | undefined
      try {
        claimed = await mutateConversation(this.options, async scope => {
          const state = await scope.store.get()
          if (conversationAdmissionRuntimeBackend.admissionClaimRecoveryBlocked({ recoveryActive: this.options.recovery.active() })) return false
          if (conversationAdmissionRuntimeBackend.admissionClaimUpgradeBlocked({ pendingUpgrade: await this.options.recovery.pendingUpgrade() })) return false
          if (conversationAdmissionRuntimeBackend.admissionClaimMaintenanceBlocked({ pendingMaintenance: Boolean(await this.options.recovery.pendingMaintenance?.()) })) return false
          if (conversationAdmissionRuntimeBackend.admissionClaimStateBlocked({ state })) return false
          if (accept && !await accept(scope)) return false
          const admissionID = crypto.randomUUID()
          const startedAt = Date.now()
          const plan = conversationAdmissionRuntimeBackend.admissionClaimStartPlan({ admissionID, now: startedAt })
          await scope.store.patch(plan.patch as Partial<ConversationState>)
          await scope.jobs.schedule(plan.job.kind, plan.job.at, plan.job.payload)
          telemetry = plan.telemetry
          return true
        })
      } catch {
        console.warn("admission claim was not persisted")
      }
      if (claimed) {
        this.currentGeneration++
        this.admitting = true
        if (telemetry) this.emitTelemetry(telemetry)
      }
      return claimed
    })
  }

  async enqueue(text: string, slack?: SlackTarget, options: EnqueueOptions = {}): Promise<QueueAdmissionOutcome> {
    let outcome: QueueAdmissionOutcome
    try {
      outcome = await this.withLock(() =>
        mutateConversation(this.options, scope => this.enqueueOwned(text, slack, options, scope)))
    } catch (error) {
      console.warn("queue admission was not persisted")
      return { kind: "unavailable", message: errorMessage(error) }
    }
    return this.accepted(outcome, slack)
  }

  /** Caller holds the admission lock and transaction through its own receipt write. */
  async enqueueOwned(text: string, slack: SlackTarget | undefined, options: EnqueueOptions, scope = this.host): Promise<QueueAdmissionOutcome> {
    const recoveryGate = conversationAdmissionsBackend.admissionEnqueueGate({ recoveryActive: this.options.recovery.active() })
    if (recoveryGate.action === "unavailable") return recoveryGate.outcome as QueueAdmissionOutcome
    const gate = recoveryGate.action === "check-upgrade"
      ? conversationAdmissionsBackend.admissionEnqueueGate({ recoveryActive: false, pendingUpgrade: await this.options.recovery.pendingUpgrade() })
      : recoveryGate
    if (gate.action === "unavailable") return gate.outcome as QueueAdmissionOutcome
    const planNow = Date.now()
    const queueLimit = queueCapacity(this.options.queueLimit)
    const id = crypto.randomUUID()
    const entryNow = Date.now()
    const prepared = conversationAdmissionsBackend.admissionEnqueuePrepare<QueuedMessage>({
      id, planNow, entryNow, text, slack: slack ?? null, options, queueLimit,
    })
    return this.persistEnqueue(prepared.entry, options, prepared.plan, scope)
  }

  /** One admission decision, inside the caller's serialized transaction. */
  private async persistEnqueue(
    entry: QueuedMessage,
    options: EnqueueOptions,
    plan: EnqueuePlan,
    scope: AdmissionMutation,
  ): Promise<QueueAdmissionOutcome> {
    const pendingMaintenance = Boolean(await this.options.recovery.pendingMaintenance?.())
    const blocked = conversationAdmissionsBackend.admissionEnqueueBlockedGate({
      pendingMaintenance, replace: options.replace, admitting: this.admitting,
    })
    if (blocked.action === "outcome") return blocked.outcome as QueueAdmissionOutcome
    if (blocked.action === "need-state") {
      const state = await scope.store.get()
      return conversationAdmissionsBackend.admissionEnqueueBlockedState({ state, limit: plan.queueLimit }) as QueueAdmissionOutcome
    }
    if (conversationAdmissionsBackend.admissionBranchRequest({ options })) return this.enqueueBranch(entry, options, plan, scope)
    const waiting = await this.waiting(options, plan, scope.store)
    if (waiting) return waiting
    return this.beginAndEnqueue(entry, options, plan, scope)
  }

  /** Persist the original receipt in the same transaction as the turn, queue and retry job. */
  private async enqueueBranch(
    entry: QueuedMessage,
    options: EnqueueOptions,
    plan: EnqueuePlan,
    scope: AdmissionMutation,
  ): Promise<QueueAdmissionOutcome> {
    const state = await scope.store.get()
    const gate = conversationAdmissionsBackend.admissionBranchGate({ state, options })
    if (gate.action === "outcome") return gate.outcome as QueueAdmissionOutcome
    const result = await this.beginAndEnqueue(entry, options, plan, scope)
    if (result.kind === "enqueued") await scope.store.patch(gate.patch)
    return result
  }

  /** A key that already names a waiting entry replays, conflicts, or repeats. */
  private async waiting(
    options: { idempotencyKey?: string; turn?: TurnRecord },
    plan: EnqueuePlan,
    store: ConversationStore,
  ): Promise<QueueAdmissionOutcome | undefined> {
    if (!conversationAdmissionsBackend.admissionWaitingGate({ options })) return undefined
    const state = await store.get()
    return conversationAdmissionsBackend.admissionWaitingDecision({ state, options, limit: plan.queueLimit }) ?? undefined
  }

  private async beginAndEnqueue(
    entry: QueuedMessage,
    options: EnqueueOptions,
    plan: EnqueuePlan,
    scope: AdmissionMutation,
  ): Promise<QueueAdmissionOutcome> {
    const begin = conversationAdmissionsBackend.admissionBeginPlan<TurnRecord>({ entry, options })
    if (begin.action === "store") return this.storeEntry(entry, options, plan, scope)
    const begun = await scope.store.beginTurn(begin.turn, {
      key: options.idempotencyKey, workOrder: options.workOrder, delegation: options.delegation,
    })
    const gate = conversationAdmissionsBackend.admissionBeginGate({ begun })
    if (gate.action === "return") return gate.outcome as QueueAdmissionOutcome
    const result = await this.storeEntry(entry, options, plan, scope)
    const after = conversationAdmissionsBackend.admissionBeginAfterStore({ result, begun })
    if (after.action === "abandon") {
      // Nothing was queued, so the turn and its key must stay reusable.
      await scope.store.abandonTurn(begin.turn.id, options.idempotencyKey)
    }
    return after.outcome as QueueAdmissionOutcome
  }

  private async storeEntry(
    entry: QueuedMessage,
    options: { replace?: boolean },
    plan: EnqueuePlan,
    scope: AdmissionMutation,
  ): Promise<QueueAdmissionOutcome> {
    const result = await scope.store.enqueue(entry, plan.queueLimit, options.replace)
    const { job } = conversationAdmissionsBackend.admissionStoreJob({
      result, entryID: entry.id, replace: options.replace, nextAttemptAt: plan.nextAttemptAt,
    })
    if (job) await scope.jobs.schedule(job.kind, job.at, job.payload)
    return result
  }

  /** Announce a queued entry once, and answer with the persisted receipt. */
  private async accepted(
    outcome: QueueAdmissionOutcome,
    slack?: SlackTarget,
  ): Promise<QueueAdmissionOutcome> {
    const effect = conversationAdmissionsBackend.admissionAcceptedEffect({ outcome })
    if (!effect.announce) return outcome
    void this.options.delivery.count(effect.count)
    this.emitTelemetry(effect.telemetry)
    if (slack) {
      const notice = await this.queuedNotice(effect.position)
      await this.options.delivery.postChunked(slack.channel, notice.text, slack.replyTs, notice.blocks).catch(() => {})
    }
    return outcome
  }

  /**
   * What a queued message is actually waiting for. A paused settlement retains
   * a dispatched reservation, which blocks every drain, so promising a retry
   * there would name work nothing is going to do.
   */
  private async queuedNotice(position: number) {
    const state = await this.options.store.get().catch(() => undefined)
    return conversationAdmissionsBackend.admissionQueuedNotice({ position, state: state ?? null })
  }

  private async postNotice(post: AdmissionSlackPostJson | null): Promise<void> {
    if (!post) return
    await this.options.delivery.postChunked(post.channel, post.text, post.replyTs).catch(() => {})
  }

  async scheduleQueuedRetry(
    queued: QueuedMessage,
    retryAt: number,
    updates: Partial<QueuedMessage> = {},
    reason: string,
  ): Promise<void> {
    await mutateConversation(this.options, async ({ store, jobs }) => {
      const plan = conversationAdmissionsBackend.admissionScheduleRetryPlan<Partial<QueuedMessage>>({ queued, retryAt, updates, reason })
      const updated = await store.updateQueueHead(queued.id, plan.updates)
      if (!updated) return
      await store.advance(plan.advance)
      await jobs.schedule(plan.job.kind, plan.job.at, plan.job.payload)
    })
  }

  private async wakeQueueHead(reason: string, scope: AdmissionMutation): Promise<void> {
    const state = await scope.store.get()
    const target = conversationAdmissionsBackend.admissionWakeHeadTarget({ state, reason })
    if (target.action !== "schedule") return
    const plan = conversationAdmissionsBackend.admissionWakeHeadPlan({
      queueID: target.queueID, nextAttemptAt: target.nextAttemptAt, reason: target.reason, now: Date.now(),
    })
    await scope.jobs.schedule(plan.kind, plan.at, plan.payload)
  }

  private scheduleCurrentQueueHead(reason: string): Promise<void> {
    return mutateConversation(this.options, scope => this.wakeQueueHead(reason, scope))
  }

  async drainQueue(): Promise<boolean> {
    const admitting = this.admitting
    const pumping = admitting ? false : this.options.recovery.pumping()
    const active = admitting || pumping ? false : this.options.recovery.active()
    if (conversationAdmissionRuntimeBackend.admissionDrainBlocked({ admitting, pumping, active })) return false
    const queued = await this.claimQueueHead()
    if (!queued) return false
    const generation = this.generation
    this.emitTelemetry(conversationAdmissionRuntimeBackend.admissionDrainTelemetry())
    try {
      return await this.drainClaimedQueueHead(queued)
    } finally {
      if (generation === this.generation) this.admitting = false
    }
  }

  private async drainClaimedQueueHead(queued: QueuedMessage): Promise<boolean> {
    const blocked = queued.automation && await this.verifyAutomationOwner(queued.automation)
    if (blocked) return this.blockQueuedAutomation(queued, blocked)
    if (!await this.preflightQueued(queued)) return false
    let session: QueuedSession
    try { session = await this.prepareQueuedSession(queued) }
    catch (error) { return this.queuedSessionFailed(queued, error) }
    const reservation = await this.reserveQueued(queued)
    if (!reservation || await this.releaseWithdrawn(queued.id, reservation)) return false
    return this.dispatchQueued(queued, session, reservation)
  }

  private async preflightQueued(queued: QueuedMessage): Promise<boolean> {
    const quota = await this.options.quota?.preflight()
    if ((await this.options.store.get()).queue?.[0]?.id !== queued.id) return false
    if (quota?.kind === "refused") {
      await blockQueuedQuota(this.options, queued, quota.refusal, this.quotaHost)
      return false
    }
    if (quota?.kind === "unavailable") {
      await retryQueuedQuotaUnavailable(this.options, queued, quota.reason, this.quotaHost)
      return false
    }
    return true
  }

  private async verifyAutomationOwner(owner: AutomationQueueOwner): Promise<AutomationBlock | null> {
    const automation = this.options.automation
    if (!automation) return conversationAdmissionRuntimeBackend.admissionAutomationVerifyDefault({ kind: "missing" }).outcome
    return automation.verify(owner).catch(() =>
      conversationAdmissionRuntimeBackend.admissionAutomationVerifyDefault({ kind: "failed" }).outcome)
  }

  private async blockQueuedAutomation(queued: QueuedMessage, reason: AutomationBlock): Promise<false> {
    const entry = conversationAdmissionRuntimeBackend.admissionAutomationBlockEntry({ queued })
    if (entry.action !== "reconcile") return false
    const attempt = await this.reconcileAutomationHold()
    const plan = conversationAdmissionRuntimeBackend.admissionAutomationBlockPlan({ queued, attempt })
    if (plan.action === "retry") {
      // The attempt is not provably finished. Keep the queue head, the turn and
      // the workspace untouched, and leave the persisted hold for a later lookup.
      const retryAt = Date.now() + plan.delayMs
      await this.scheduleQueuedRetry(queued, retryAt, plan.updates, plan.reason)
      return false
    }
    await this.withLock(() => mutateConversation(this.options, async scope => {
      if (!await scope.store.removeQueueHead(queued.id)) return
      const turn = conversationAdmissionRuntimeBackend.admissionAutomationBlockTurn({ queued })
      if (turn.transition) {
        await scope.store.transitionTurn(turn.turnID, conversationAdmissionRuntimeBackend.admissionFailedTurnPatch({ now: Date.now() }))
      }
      const state = await scope.store.get()
      const advance = conversationAdmissionRuntimeBackend.admissionAutomationBlockAdvance({ state })
      await scope.store.advance(advance.phase)
      await this.options.automation?.blockOwned(entry.runID, reason)
      await this.wakeQueueHead(advance.wakeReason, scope)
    }))
    return false
  }

  /** Read the one persisted budget attempt; Settings owns the hold itself. */
  private async reservation(): Promise<BudgetReservation | undefined> {
    return (await this.options.store.get()).budgetReservation
  }

  /**
   * Reconcile the one persisted budget attempt before abandoning queued work.
   * Settings owns the hold; the local record is only a pointer to it. A missing
   * date means a grant may have been acknowledged centrally but not locally, so
   * the same reservation identity is looked up again. That is a lookup, not a
   * replay: no second ID is proposed and no prompt is resubmitted.
   */
  private async reconcileAutomationHold(): Promise<BudgetAttempt> {
    const hold = await this.reservation()
    const start = conversationAdmissionRuntimeBackend.admissionReconcileStart({ hold: hold ?? null })
    if (start.action === "finished") return start.attempt
    const currentHold = start.hold
    if (start.action === "release") {
      const released = await this.options.budgetReservations.release(currentHold)
      const after = conversationAdmissionRuntimeBackend.admissionReconcileReleased({ released })
      if (after.action === "finished") return after.attempt
    }
    // The release was not acknowledged, or the grant date was never persisted.
    // Never look up a different attempt that replaced this one in the meantime.
    const beforeLookup = await this.reservation()
    const local = conversationAdmissionRuntimeBackend.admissionReconcileLocal({ hold: currentHold, beforeLookup: beforeLookup ?? null })
    if (local.action === "finished") return local.attempt
    return this.classifyAcquiredAttempt(await this.options.budgetReservations.acquire())
  }

  /** Map Settings' answer about the held attempt to a durable disposition. */
  private async classifyAcquiredAttempt(result: BudgetReservationResult): Promise<BudgetAttempt> {
    const current = await this.reservation()
    const pre = conversationAdmissionRuntimeBackend.admissionClassifyAcquiredPre({ result, current: current ?? null })
    if (pre.action === "attempt") return pre.attempt
    const released = await this.options.budgetReservations.release(pre.reservation)
    if (released) return conversationAdmissionRuntimeBackend.admissionClassifyGranted({ released, retained: null })
    const retained = await this.reservation()
    return conversationAdmissionRuntimeBackend.admissionClassifyGranted({ released: false, retained: retained ?? null })
  }

  private claimQueueHead(): Promise<QueuedMessage | undefined> {
    // Claim the queued work under the same lock as admissions, so a new
    // message cannot start while the queue is being drained.
    return this.withLock(async () => {
      const state = await this.options.store.get()
      // The warm stream stays connected while idle; it must not block the queue.
      if (await this.options.recovery.pendingMaintenance?.()) return undefined
      const eligible = conversationAdmissionRuntimeBackend.admissionClaimHeadEligible({
        state, admitting: this.admitting, pumping: this.options.recovery.pumping(),
        active: this.options.recovery.active(), pendingMaintenance: false,
      })
      if (eligible.action !== "check-time") return undefined
      const decision = conversationAdmissionRuntimeBackend.admissionClaimHeadTime({ state, queued: eligible.queued, now: Date.now() })
      if (decision.action !== "claim") return undefined
      await this.options.store.advance(decision.advance)
      this.currentGeneration++
      this.admitting = true
      return decision.queued as QueuedMessage
    })
  }

  private async prepareQueuedSession(queued: QueuedMessage): Promise<QueuedSession> {
    const turnPlan = conversationAdmissionRuntimeBackend.admissionQueuedTurnPlan({ queued })
    const turn = turnPlan.fetch ? await this.options.store.getTurn(turnPlan.turnID) : undefined
    const plan = conversationAdmissionRuntimeBackend.admissionQueuedSessionPlan<WorkspaceRevisionTurn>({ queued, turn: turn ?? null })
    const sessionID = plan.action === "resume"
      ? await this.options.session.resumeRevision(plan.sessionID)
      : await this.options.session.ensure(plan.text, plan.transport, plan.slack, plan.model)
    const baseline = await this.options.session.baseline(sessionID)
    if (plan.verify) await this.options.verifyRevision(plan.revision)
    return { sessionID, baseline, revision: plan.revision, model: plan.model }
  }

  private async releaseRevisionHold(queued: QueuedMessage): Promise<void> {
    const state = await this.options.store.get()
    const gate = conversationAdmissionRuntimeBackend.admissionReleaseRevisionGate({ state, queued })
    if (gate.action !== "release") return
    // Ambiguous releases retain ownership through the existing accounting recovery path.
    await this.options.budgetReservations.release(gate.reservation)
  }

  private async blockQueuedRevision(queued: QueuedMessage, code: WorkspaceRevisionBlock): Promise<boolean> {
    const plan = conversationAdmissionsBackend.admissionBlockRevisionPlan({ code })
    const removed = await this.withLock(async () => {
      await this.releaseRevisionHold(queued)
      return mutateConversation(this.options, async scope => {
        const blocked = await scope.store.blockQueuedRevision(queued.id, code)
        if (blocked) await this.wakeQueueHead(plan.wakeReason, scope)
        return blocked
      })
    })
    if (removed) this.emitTelemetry(plan.telemetry)
    return removed
  }

  private async queuedSessionFailed(queued: QueuedMessage, error: unknown): Promise<false> {
    try { return await this.handleQueuedSessionFailure(queued, error) }
    finally { this.admitting = false }
  }

  private async handleQueuedSessionFailure(queued: QueuedMessage, error: unknown): Promise<false> {
    const message = errorMessage(error)
    const decision = conversationAdmissionRuntimeBackend.admissionSessionFailureDecision({
      queued,
      modelUnavailable: error instanceof TurnModelUnavailable,
      revisionBlocked: error instanceof WorkspaceRevisionBlocked,
      revisionCode: error instanceof WorkspaceRevisionBlocked ? error.code : null,
      capacity: isCapacityRejection(error),
      message,
    })
    if (decision.action === "finish") return this.finishFailedQueueHead(queued, message, decision.attempts, decision.reason)
    if (decision.action === "block_revision") {
      await this.blockQueuedRevision(queued, decision.code as WorkspaceRevisionBlock)
      return false
    }
    if (decision.action === "capacity") {
      this.emitTelemetry(decision.telemetry)
      const retryAt = Date.now() + decision.delayMs
      await this.scheduleQueuedRetry(queued, retryAt, decision.updates, decision.reason)
      return false
    }
    if (decision.action === "retry") {
      const retryAt = Date.now() + decision.delayMs
      await this.scheduleQueuedRetry(queued, retryAt, decision.updates, decision.reason)
      return false
    }
    return this.failQueuedSession(queued, message, decision.attempts)
  }

  private async failQueuedSession(queued: QueuedMessage, message: string, attempts: number): Promise<false> {
    const gate = conversationAdmissionRuntimeBackend.admissionFailureGate({ queued })
    if (gate.action === "block_automation") return this.blockQueuedAutomation(queued, gate.reason)
    if (await this.blockQueuedRevision(queued, gate.code as WorkspaceRevisionBlock)) return false
    return this.finishFailedQueueHead(queued, message, attempts, "session_start_retry_limit")
  }

  private async finishFailedQueueHead(queued: QueuedMessage, message: string, attempts: number, reason: AdmissionFailure): Promise<false> {
    const plan = conversationAdmissionRuntimeBackend.admissionFinishFailedPlan({ queued, message, attempts, reason })
    await this.withLock(() => mutateConversation(this.options, async scope => {
      if (await scope.store.failQueueHead(queued.id, message, plan.failReason)) {
        await this.wakeQueueHead(plan.wakeReason, scope)
      }
    }))
    void this.options.delivery.count(plan.count)
    this.emitLifecycle(plan.telemetry)
    await this.options.delivery.event(plan.event, plan.eventOptions)
    await this.postNotice(plan.slackPost)
    return false
  }

  private async reserveQueued(queued: QueuedMessage): Promise<BudgetReservation | undefined> {
    const reservation = await this.options.budgetReservations.acquire(queued.id)
    if (reservation.kind === "quota_refused") {
      await blockQueuedQuota(this.options, queued, reservation.refusal, this.quotaHost)
      return undefined
    }
    if (reservation.kind === "quota_unavailable") {
      await retryQueuedQuotaUnavailable(this.options, queued, reservation.message, this.quotaHost)
      return undefined
    }
    const decision = conversationAdmissionRuntimeBackend.admissionReserveDecision({ queued, reservation })
    if (decision.action === "denied") {
      await this.queuedBudgetDenied(queued, decision.message)
      return undefined
    }
    if (decision.action === "retry_budget") {
      this.admitting = false
      const retryAt = Date.now() + decision.delayMs
      await this.postNotice(decision.slackPost)
      await this.scheduleQueuedRetry(queued, retryAt, decision.updates, decision.reason)
      return undefined
    }
    if (decision.action === "already_dispatched") {
      await this.resumeDispatched()
      await this.postNotice(decision.slackPost)
      return undefined
    }
    return decision.reservation
  }

  private async queuedBudgetDenied(queued: QueuedMessage, message: string): Promise<void> {
    const decision = conversationAdmissionRuntimeBackend.admissionBudgetDeniedDecision({ queued })
    if (decision.action === "block_automation") {
      await this.blockQueuedAutomation(queued, decision.reason)
      return
    }
    this.admitting = false
    const plan = conversationAdmissionRuntimeBackend.admissionBudgetDeniedRetryPlan({ queued, message, now: Date.now() })
    await this.postNotice(plan.slackPost)
    await this.scheduleQueuedRetry(queued, plan.retryAt, plan.updates, plan.reason)
  }

  private async releaseWithdrawn(queueID: string, reservation: BudgetReservation): Promise<boolean> {
    const hold = await this.reservation()
    if (!hold?.cancelled || hold.dispatched || hold.reservationID !== reservation.reservationID ||
      hold.date !== reservation.date || hold.queueID !== queueID) return false
    await this.options.budgetReservations.release(hold)
    return true
  }

  private async dispatchQueued(queued: QueuedMessage, { sessionID, baseline, revision, model }: QueuedSession, reservation: BudgetReservation): Promise<boolean> {
    const dispatch = { sessionID, reservationID: reservation.reservationID, reservationDate: reservation.date,
      turnID: queued.turnID, generation: this.generation }
    let marked: boolean | "scope_changed"
    try {
      const verify = revision ? () => this.options.verifyRevision(revision) : undefined
      const deadline = dispatchDeadlinePolicy(await this.options.settings())
      const mark = () => this.options.budgetReservations.markDispatched(reservation, baseline, { queueID: queued.id, verify, appliedModel: model }, deadline)
      const owner = queued.automation
      marked = owner ? await this.markAutomationDispatch(owner, mark) : await mark()
    } catch (error) { return this.queuedSessionFailed(queued, error) }
    const plan = conversationAdmissionRuntimeBackend.admissionAfterMarkerPlan({ marked })
    if (plan.action === "scope_changed") return this.blockQueuedAutomation(queued, plan.action)
    if (plan.action === "marker_retry") {
      if (await this.releaseWithdrawn(queued.id, reservation)) return false
      this.admitting = false
      const retryAt = Date.now() + plan.delayMs
      await this.scheduleQueuedRetry(queued, retryAt, plan.updates, plan.reason)
      return false
    }
    // The dispatch marker already persisted turn observation. A best-effort
    // wake for the next queue head must never prevent this head's one prompt.
    await this.scheduleCurrentQueueHead(plan.wakeReason).catch(() => {
      console.warn("next queued admission wake was not persisted")
    })
    return this.promptQueued(queued, dispatch, baseline)
  }

  private async promptQueued(queued: QueuedMessage, dispatch: AcceptedDispatch, baseline?: string): Promise<boolean> {
    const { sessionID, reservationID } = dispatch
    try {
      // Once marked, request failure is ambiguous and this queue item must not
      // be replayed or released as if dispatch definitely never happened.
      await this.options.prompt(sessionID, queued.text, reservationID, queuedSource(queued), dispatch.reservationDate)
    } catch (error) {
      const failure = conversationAdmissionRuntimeBackend.admissionDispatchAmbiguousPlan({ queued, message: errorMessage(error) })
      if (!await this.recordAccepted(baseline, failure.dispatchOutcome, dispatch)) return false
      void this.options.delivery.count(failure.count)
      this.emitTelemetry(failure.telemetry)
      if (!await this.dispatchCurrent(dispatch)) return false
      await this.options.delivery.event({ ...failure.event, turnID: dispatch.turnID },
        { slackOwner: state => ownsDispatchNotice(state, dispatch) }).catch(() => {})
      if (failure.slackPost && await this.dispatchCurrent(dispatch)) await this.postNotice(failure.slackPost)
      return false
    }

    // The dispatch marker already consumed this queued item atomically. A new
    // follow-up may have been queued while the provider request was pending.
    const success = conversationAdmissionRuntimeBackend.admissionDispatchSuccessPlan({ queued })
    if (!await this.recordAccepted(baseline, success.dispatchOutcome, dispatch)) return true
    void this.options.delivery.count(success.count)
    this.emitTelemetry(success.telemetry)
    const settings = await this.options.settings().catch(() => undefined)
    if (settings?.streaming) await this.startStreamIfCurrent(dispatch, () => this.options.waitUntil(this.options.startStream(sessionID)))
    return true
  }

  private markAutomationDispatch(owner: AutomationQueueOwner, mark: () => Promise<boolean>): Promise<boolean | "scope_changed"> {
    return this.withLock(async () => {
      const matched = this.options.automation ? await this.options.automation.scopeMatches(owner) : false
      const decision = conversationAdmissionRuntimeBackend.admissionMarkAutomationDecision({ matched })
      return decision.action === "mark" ? mark() : decision.action
    })
  }

  recordAccepted(
    baseline: string | undefined,
    outcome?: "acknowledged" | "ambiguous",
    owner?: AcceptedDispatch,
  ): Promise<boolean | void> {
    return this.withLock(async () => {
      if (!this.currentClaim(owner)) return false
      try {
        const dispatch = owner ?? untrackedDispatch(await this.options.store.recoveryState())
        if (!dispatch) return false
        const detach = outcome === "ambiguous" && dispatch.detachOnAmbiguity === true
        const run = (recovery: boolean) => this.startRun(dispatch, baseline, detach, recovery)
        const started = await run(false).catch(() => run(true))
        if (!started) return false
        const identity = { sessionID: dispatch.sessionID, turnID: dispatch.reservationID }
        this.emitLifecycle(started === "recovered"
          ? { event: "turn.start.failed", result: "failed", reasonCode: "bookkeeping_failed" }
          : { ...identity, event: "turn.started", result: "started", reasonCode: "dispatch_accepted" })
        if (outcome) this.emitLifecycle({
          ...identity, event: "admission.settled", result: "settled",
          reasonCode: outcome === "acknowledged" ? "dispatch_acknowledged" : "dispatch_ambiguous",
        })
        return true
      } finally {
        this.admitting = false
      }
    }).catch(() => false)
  }

  private async dispatchCurrent(owner: AcceptedDispatch): Promise<boolean> {
    try {
      if (!this.currentClaim(owner) || await this.options.quota?.pendingStop?.()) return false
      return ownsDispatchNotice(await this.options.store.recoveryState(), owner)
    } catch { return false }
  }

  startStreamIfCurrent(owner: AcceptedDispatch, start: () => void): Promise<void> {
    return this.withLock(async () => {
      if (await this.dispatchCurrent({ ...owner, detachOnAmbiguity: false })) start()
    }).catch(() => undefined)
  }

  async resumeDispatched(scheduleRecovery = true): Promise<void> {
    this.admitting = false
    const advance = conversationAdmissionRuntimeBackend.admissionResumeDispatchedAdvance()
    if (!(await this.options.store.advance(advance.advance))) {
      await this.options.store.patch(advance.fallbackPatch).catch(() => {})
    }
    const state = await this.options.store.get()
    const plan = conversationAdmissionRuntimeBackend.admissionResumeDispatchedWakePlan({ scheduleRecovery, state })
    if (plan.schedule) {
      await this.host.jobs.schedule(plan.kind, Date.now() + plan.delayMs, plan.payload).catch(() => {})
    }
  }

  private async startRun(owner: AcceptedDispatch, baseline: string | undefined, detach: boolean, recovery: boolean) {
    if (await this.options.quota?.pendingStop?.()) return false
    return mutateConversation(this.options, async ({ store, jobs }) => {
      const current = await store.recoveryState()
      if (!awaitingAcceptance(current, owner)) return false
      await store.patch(acceptedPatch(current, baseline, detach, this.options.runtimeGeneration?.()))
      await jobs.schedule("turn:observe", Date.now() + POLL_MS, {
        sessionID: owner.sessionID, reservationID: owner.reservationID, reservationDate: owner.reservationDate,
        reason: recovery ? "accepted-turn-bookkeeping-recovery" : "turn-started",
      })
      return recovery ? "recovered" : "started"
    })
  }
}
