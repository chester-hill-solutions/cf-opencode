import { ConversationStore, type KeyValueStorage, type BudgetReservation, type ConversationPhase, type ConversationState, type QueueEnqueueResult, type QueuedMessage, type SlackTarget } from "../state"
import type { ConversationBudgetReservations, BudgetReservationResult } from "./budget-reservations"
import type { ConversationJobKind, ConversationJobPayload } from "./job-descriptors"
import { mutateConversation, type ConversationMutation, type ConversationTransactionStorage } from "./mutation"
import { errorMessage } from "./error-message"
import type { HarnessSettings } from "../settings"
import { dispatchDeadlinePolicy } from "./turn-deadline-clock"
import type { ConversationEvent } from "../events"
import { nextBudgetReset } from "../budget"
import { CAPACITY_ERROR, CAPACITY_RETRY_MS, isCapacityRejection, queueCapacity } from "../queue"
import { claimedQueuedRevision, waitingKey, type AdmissionFailure, type TurnRecord } from "../turns"
import { TurnModelUnavailable } from "../turn-model"
import { emitConversationTelemetry, type ConversationTelemetrySink } from "./telemetry"
import { WorkspaceRevisionBlocked, type WorkspaceRevisionBlock, type WorkspaceRevisionTurn } from "../workspace-revision"
import { slackNotice, type SlackNoticeBlocks } from "../slack-notices"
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

function existingBranchTask(state: ConversationState, turn: TurnRecord, bindingID: string): QueueAdmissionOutcome | undefined {
  const task = state.branchTask
  if (task) {
    if (task.bindingID !== bindingID) return { kind: "expired" }
    if (task.digest !== turn.digest) return { kind: "conflict", turnID: task.turnID }
    const prior = state.turns?.find(record => record.id === task.turnID)
    return prior ? { kind: "replayed", turn: prior } : { kind: "expired" }
  }
  if (state.turns?.length || state.queue?.length) return { kind: "expired" }
  return undefined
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
  return phase === "admitting" || phase === "running" || phase === "settling" || phase === "queued"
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
  private async claimBlocked(state: ConversationState): Promise<boolean> {
    return this.options.recovery.active() || await this.options.recovery.pendingUpgrade() || Boolean(await this.options.recovery.pendingMaintenance?.()) ||
      (state.queue?.length ?? 0) > 0 || isBusyPhase(state.phase)
  }
  claim(accept?: (scope: AdmissionMutation) => Promise<boolean>): Promise<boolean> {
    return this.withLock(async () => {
      let claimed = false
      try {
        claimed = await mutateConversation(this.options, async scope => {
          const state = await scope.store.get()
          if (await this.claimBlocked(state)) return false
          if (accept && !await accept(scope)) return false
          const admissionID = crypto.randomUUID()
          const admissionStartedAt = Date.now()
          await scope.store.patch({ phase: "admitting", admissionID, admissionStartedAt })
          await scope.jobs.schedule("recovery:wake", admissionStartedAt + POLL_MS, {
            admissionID,
            reason: "inflight-admission-recovery",
          })
          return true
        })
      } catch {
        console.warn("admission claim was not persisted")
      }
      if (claimed) {
        this.currentGeneration++
        this.admitting = true
        this.emitLifecycle({ event: "admission.started", result: "started" })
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
    if (this.options.recovery.active()) return { kind: "unavailable", message: "conversation recovery is active" }
    if (await this.options.recovery.pendingUpgrade()) return { kind: "unavailable", message: "runtime upgrade is pending" }
    const plan = { nextAttemptAt: Date.now() + 5000, queueLimit: queueCapacity(this.options.queueLimit) }
    const entry: QueuedMessage = {
      id: crypto.randomUUID(),
      enqueuedAt: Date.now(),
      source: slack ? "slack" : "http",
      text,
      ...(options.idempotencyKey ? { idempotencyKey: options.idempotencyKey } : {}),
      ...(options.turn ? { turnID: options.turn.id } : {}),
      ...(slack ? { slack } : {}),
      ...(options.automation ? { automation: options.automation } : {}),
      attempts: 0,
      nextAttemptAt: plan.nextAttemptAt,
    }
    return this.persistEnqueue(entry, options, plan, scope)
  }

  /** One admission decision, inside the caller's serialized transaction. */
  private async persistEnqueue(
    entry: QueuedMessage,
    options: EnqueueOptions,
    plan: EnqueuePlan,
    scope: AdmissionMutation,
  ): Promise<QueueAdmissionOutcome> {
    const blocked = await this.blocked(options, plan, scope.store)
    if (blocked) return blocked
    if (options.branchBindingID) return this.enqueueBranch(entry, options, plan, scope)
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
    const { turn, branchBindingID: bindingID } = options
    const state = await scope.store.get()
    if (!turn || !bindingID || state.workspaceRepository?.bindingID !== bindingID) return { kind: "expired" }
    const existing = existingBranchTask(state, turn, bindingID)
    if (existing) return existing
    const result = await this.beginAndEnqueue(entry, options, plan, scope)
    if (result.kind === "enqueued") {
      await scope.store.patch({ branchTask: { bindingID, turnID: turn.id, digest: turn.digest } })
    }
    return result
  }

  /** Refusals that outrank a new entry: maintenance, or a replace mid-admission. */
  private async blocked(
    options: { replace?: boolean },
    plan: EnqueuePlan,
    store: ConversationStore,
  ): Promise<QueueAdmissionOutcome | undefined> {
    if (await this.options.recovery.pendingMaintenance?.()) {
      return { kind: "unavailable", message: "workspace maintenance is pending" }
    }
    if (options.replace && this.admitting) {
      const state = await store.get()
      return { kind: "admission_in_progress", depth: state.queue?.length ?? 0, limit: plan.queueLimit }
    }
    return undefined
  }

  /** A key that already names a waiting entry replays, conflicts, or repeats. */
  private async waiting(
    options: { idempotencyKey?: string; turn?: TurnRecord },
    plan: EnqueuePlan,
    store: ConversationStore,
  ): Promise<QueueAdmissionOutcome | undefined> {
    if (!options.idempotencyKey) return undefined
    return waitingKey(await store.get(), options.idempotencyKey, plan.queueLimit, options.turn?.digest)
  }

  private async beginAndEnqueue(
    entry: QueuedMessage,
    options: EnqueueOptions,
    plan: EnqueuePlan,
    scope: AdmissionMutation,
  ): Promise<QueueAdmissionOutcome> {
    if (!options.turn) return this.storeEntry(entry, options, plan, scope)
    const begun = await scope.store.beginTurn(
      { ...options.turn, queueID: entry.id },
      { key: options.idempotencyKey, workOrder: options.workOrder, delegation: options.delegation },
    )
    if (begun.kind !== "created") return begun
    const result = await this.storeEntry(entry, options, plan, scope)
    if (result.kind !== "enqueued") {
      // Nothing was queued, so the turn and its key must stay reusable.
      await scope.store.abandonTurn(options.turn.id, options.idempotencyKey)
      return result
    }
    return { ...result, turn: begun.turn }
  }

  private async storeEntry(
    entry: QueuedMessage,
    options: { replace?: boolean },
    plan: EnqueuePlan,
    scope: AdmissionMutation,
  ): Promise<QueueAdmissionOutcome> {
    const result = await scope.store.enqueue(entry, plan.queueLimit, options.replace)
    if (result.kind !== "enqueued" || result.position !== 1) return result
    await scope.jobs.schedule("admission:retry", plan.nextAttemptAt, {
      queueID: entry.id,
      reason: options.replace ? "queued-admission-replaced" : "queued-admission",
    })
    return result
  }

  /** Announce a queued entry once, and answer with the persisted receipt. */
  private async accepted(
    outcome: QueueAdmissionOutcome,
    slack?: SlackTarget,
  ): Promise<QueueAdmissionOutcome> {
    if (outcome.kind !== "enqueued") return outcome
    if (outcome.duplicate) return outcome
    void this.options.delivery.count("queue.enqueued")
    this.emitLifecycle({ event: "queue.enqueued", result: "scheduled", reasonCode: "queued" })
    if (slack) {
      const { text, blocks } = await this.queuedNotice(outcome.position)
      await this.options.delivery.postChunked(slack.channel, text, slack.replyTs, blocks).catch(() => {})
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
    const context = `Position ${position} when queued`
    if (state?.settlementError && state.budgetReservation?.dispatched) {
      return slackNotice("Queued", "Waiting for the previous turn’s usage to settle. Use !status for details.", context)
    }
    // Capacity is the one wait a user can understand: every slot is held by
    // another conversation, so this stays harness-only until one frees.
    if (state?.queue?.[0]?.lastError === CAPACITY_ERROR) {
      return slackNotice("Queued", "Waiting for a free runtime slot. I’ll check again in about 30 seconds.", context)
    }
    return slackNotice("Queued", "I’ll start when your message reaches the front and this thread is ready.", context)
  }

  async scheduleQueuedRetry(
    queued: QueuedMessage,
    retryAt: number,
    updates: Partial<QueuedMessage> = {},
    reason: string,
  ): Promise<void> {
    await mutateConversation(this.options, async ({ store, jobs }) => {
      const updated = await store.updateQueueHead(queued.id, { ...updates, nextAttemptAt: retryAt })
      if (!updated) return
      await store.advance("queued")
      await jobs.schedule("admission:retry", retryAt, { queueID: queued.id, reason })
    })
  }

  private async wakeQueueHead(reason: string, scope: AdmissionMutation): Promise<void> {
    const head = (await scope.store.get()).queue?.[0]
    if (!head) return
    await scope.jobs.schedule("admission:retry", Math.max(head.nextAttemptAt ?? 0, Date.now()), { queueID: head.id, reason })
  }

  private scheduleCurrentQueueHead(reason: string): Promise<void> {
    return mutateConversation(this.options, scope => this.wakeQueueHead(reason, scope))
  }

  async drainQueue(): Promise<boolean> {
    if (this.admitting || this.options.recovery.pumping() || this.options.recovery.active()) return false
    const queued = await this.claimQueueHead()
    if (!queued) return false
    const generation = this.generation
    this.emitLifecycle({ event: "admission.started", result: "started", reasonCode: "queued_admission" })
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
    if (!this.options.automation) return "scope_changed"
    return this.options.automation.verify(owner).catch(() => "repository_unavailable")
  }

  private async blockQueuedAutomation(queued: QueuedMessage, reason: AutomationBlock): Promise<false> {
    const owner = queued.automation
    if (!owner) return false
    const attempt = await this.reconcileAutomationHold()
    if (attempt.disposition === "committed" || attempt.disposition === "unknown") {
      // The attempt is not provably finished. Keep the queue head, the turn and
      // the workspace untouched, and leave the persisted hold for a later lookup.
      const retained = attempt.retained ? `hold ${attempt.retained.reservationID} retained` : "no local hold"
      await this.scheduleQueuedRetry(
        queued,
        Date.now() + 30_000,
        { lastError: `budget attempt ${attempt.disposition}: ${attempt.detail}; ${retained}` },
        attempt.disposition === "committed" ? "automation-hold-committed" : "automation-release-retry",
      )
      return false
    }
    await this.withLock(() => mutateConversation(this.options, async scope => {
      if (!await scope.store.removeQueueHead(queued.id)) return
      if (queued.turnID) await scope.store.transitionTurn(queued.turnID, { state: "failed", finishedAt: Date.now() })
      await scope.store.advance((await scope.store.get()).queue?.length ? "queued" : "idle")
      await this.options.automation?.blockOwned(owner.runID, reason)
      await this.wakeQueueHead("queued-after-automation-block", scope)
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
    if (!hold) return { disposition: "not-started", detail: "no budget attempt is persisted" }
    if (hold.dispatched) {
      return { disposition: "committed", retained: hold, detail: "the provider request may have been sent" }
    }
    const released = hold.date ? await this.options.budgetReservations.release(hold) : false
    if (released) return { disposition: "not-started", detail: "the durable hold was retired" }
    // The release was not acknowledged, or the grant date was never persisted.
    // Never look up a different attempt that replaced this one in the meantime.
    const beforeLookup = await this.reservation()
    if (!beforeLookup) return { disposition: "not-started", detail: "the local hold was cleared" }
    if (beforeLookup.reservationID !== hold.reservationID) {
      return { disposition: "unknown", retained: beforeLookup, detail: "local hold ownership changed during reconciliation" }
    }
    return this.classifyAcquiredAttempt(await this.options.budgetReservations.acquire())
  }

  /** Map Settings' answer about the held attempt to a durable disposition. */
  private async classifyAcquiredAttempt(result: BudgetReservationResult): Promise<BudgetAttempt> {
    const current = await this.reservation()
    if (result.kind === "already-dispatched") {
      return { disposition: "committed", retained: current, detail: "Settings reports the attempt already dispatched" }
    }
    if (result.kind === "granted") {
      const released = await this.options.budgetReservations.release(result.reservation)
      if (released) return { disposition: "not-started", detail: "the durable hold was retired" }
      const retained = await this.reservation()
      return { disposition: "unknown", retained, detail: "the durable hold exists but its release was not acknowledged" }
    }
    if (result.kind === "denied") {
      return current
        ? { disposition: "unknown", retained: current, detail: "Settings denied the hold but local ownership changed" }
        : { disposition: "failed", detail: "Settings denied the hold" }
    }
    if (result.kind === "conflict") {
      return current
        ? { disposition: "unknown", retained: current, detail: "Settings reported an ownership conflict" }
        : { disposition: "not-started", detail: "Settings retired the attempt" }
    }
    return { disposition: "unknown", retained: current, detail: "budget authority is unavailable" }
  }

  private claimQueueHead(): Promise<QueuedMessage | undefined> {
    // Claim the queued work under the same lock as admissions, so a new
    // message cannot start while the queue is being drained.
    return this.withLock(async () => {
      const state = await this.options.store.get()
      // The warm stream stays connected while idle; it must not block the queue.
      if (await this.options.recovery.pendingMaintenance?.()) return undefined
      const queued = state.queue?.[0]
      if (!queued || this.admitting || this.options.recovery.pumping() ||
        this.options.recovery.active() || state.budgetReservation?.dispatched) return undefined
      if (Date.now() < (queued.nextAttemptAt ?? 0)) return undefined
      const phase = state.phase ?? "idle"
      if (phase === "running" || phase === "settling" || phase === "admitting") return undefined
      await this.options.store.advance("admitting")
      this.currentGeneration++
      this.admitting = true
      return queued
    })
  }

  private async prepareQueuedSession(queued: QueuedMessage): Promise<QueuedSession> {
    const turn = queued.turnID ? await this.options.store.getTurn(queued.turnID) : undefined
    const revision = turn?.revision
    const sessionID = revision
      ? await this.options.session.resumeRevision(revision.sessionID)
      : await this.options.session.ensure(queued.text, queued.slack ? "slack" : "http", queued.slack, turn?.requestedModel)
    const baseline = await this.options.session.baseline(sessionID)
    if (revision) await this.options.verifyRevision(revision)
    return { sessionID, baseline, revision, model: turn?.requestedModel }
  }

  private async releaseRevisionHold(queued: QueuedMessage): Promise<void> {
    const state = await this.options.store.get()
    const reservation = state.budgetReservation
    if (reservation?.dispatched !== false || !reservation.date || !claimedQueuedRevision(state, queued.id)) return
    // Ambiguous releases retain ownership through the existing accounting recovery path.
    await this.options.budgetReservations.release(reservation)
  }

  private async blockQueuedRevision(queued: QueuedMessage, code: WorkspaceRevisionBlock): Promise<boolean> {
    const removed = await this.withLock(async () => {
      await this.releaseRevisionHold(queued)
      return mutateConversation(this.options, async scope => {
        const blocked = await scope.store.blockQueuedRevision(queued.id, code)
        if (blocked) await this.wakeQueueHead("queued-after-revision-block", scope)
        return blocked
      })
    })
    if (removed) this.emitLifecycle({ event: "queue.failed", result: "failed", reasonCode: code })
    return removed
  }

  private async queuedSessionFailed(queued: QueuedMessage, error: unknown): Promise<false> {
    try { return await this.handleQueuedSessionFailure(queued, error) }
    finally { this.admitting = false }
  }

  private async handleQueuedSessionFailure(queued: QueuedMessage, error: unknown): Promise<false> {
    if (error instanceof TurnModelUnavailable) return this.finishFailedQueueHead(queued, error, queued.attempts, "model_unavailable")
    if (error instanceof WorkspaceRevisionBlocked) {
      await this.blockQueuedRevision(queued, error.code)
      return false
    }
    // Capacity pressure is temporary and does not spend an attempt.
    if (isCapacityRejection(error)) {
      this.emitLifecycle({ event: "queue.capacity", attempt: queued.attempts, result: "scheduled", reasonCode: "capacity" })
      await this.scheduleQueuedRetry(queued, Date.now() + CAPACITY_RETRY_MS, { lastError: "container capacity reached" }, "queue-capacity-retry")
      return false
    }
    const attempts = queued.attempts + 1
    if (attempts >= 5) return this.failQueuedSession(queued, error, attempts)
    const retryAt = Date.now() + Math.min(5000 * attempts, 30_000)
    await this.scheduleQueuedRetry(queued, retryAt, { attempts, lastError: errorMessage(error) }, "queue-session-retry")
    return false
  }

  private async failQueuedSession(queued: QueuedMessage, error: unknown, attempts: number): Promise<false> {
    if (queued.automation) return this.blockQueuedAutomation(queued, "session_unavailable")
    if (await this.blockQueuedRevision(queued, "WORKSPACE_REVISION_SESSION_UNAVAILABLE")) return false
    return this.finishFailedQueueHead(queued, error, attempts, "session_start_retry_limit")
  }

  private async finishFailedQueueHead(queued: QueuedMessage, error: unknown, attempts: number, reason: AdmissionFailure): Promise<false> {
    await this.withLock(() => mutateConversation(this.options, async scope => {
      if (await scope.store.failQueueHead(queued.id, errorMessage(error), reason)) {
        await this.wakeQueueHead(reason === "model_unavailable" ? "queued-after-model-unavailable" : "queued-after-retry-limit", scope)
      }
    }))
    void this.options.delivery.count("queue.failed")
    this.emitLifecycle({ event: "queue.failed", attempt: attempts, result: "failed", reasonCode: reason === "model_unavailable" ? reason : "retry_limit" })
    await this.options.delivery.event({ type: "error", message: "queued message could not start: " + errorMessage(error) }, { slack: false })
    if (queued.slack) {
      await this.options.delivery.postChunked(queued.slack.channel, "⚠️ Couldn't start the session: " + errorMessage(error), queued.slack.replyTs).catch(() => {})
    }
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
    if (reservation.kind === "denied") {
      await this.queuedBudgetDenied(queued, reservation.message)
      return undefined
    }
    if (reservation.kind === "conflict" || reservation.kind === "unavailable") {
      this.admitting = false
      const retryAt = Date.now() + 30_000
      if (queued.slack && queued.lastError !== reservation.message) {
        await this.options.delivery.postChunked(
          queued.slack.channel,
          "⚠️ Queued message is waiting for budget authority: " + reservation.message + ".",
          queued.slack.replyTs,
        ).catch(() => {})
      }
      await this.scheduleQueuedRetry(queued, retryAt, { lastError: reservation.message }, "queue-budget-retry")
      return undefined
    }
    if (reservation.kind === "already-dispatched") {
      await this.resumeDispatched()
      if (queued.slack) {
        await this.options.delivery.postChunked(
          queued.slack.channel,
          "⚠️ The queued message is waiting for a previous prompt with an unresolved dispatch result.",
          queued.slack.replyTs,
        ).catch(() => {})
      }
      return undefined
    }
    return reservation.reservation
  }

  private async queuedBudgetDenied(queued: QueuedMessage, message: string): Promise<void> {
    if (queued.automation) {
      await this.blockQueuedAutomation(queued, "budget_denied")
      return
    }
    this.admitting = false
    const retryAt = nextBudgetReset(Date.now())
    const notice = "daily budget reached"
    if (queued.slack && queued.lastError !== notice) {
      await this.options.delivery.postChunked(
        queued.slack.channel,
        "⚠️ " + message + ". I'll retry this queued message after the daily reset.",
        queued.slack.replyTs,
      ).catch(() => {})
    }
    await this.scheduleQueuedRetry(queued, retryAt, { lastError: notice }, "queue-budget-reset")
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
    if (marked === "scope_changed") return this.blockQueuedAutomation(queued, marked)
    if (!marked) {
      if (await this.releaseWithdrawn(queued.id, reservation)) return false
      this.admitting = false
      const retryAt = Date.now() + 30_000
      await this.scheduleQueuedRetry(queued, retryAt, { lastError: "could not persist dispatch state" }, "queue-dispatch-marker-retry")
      return false
    }
    // The dispatch marker already persisted turn observation. A best-effort
    // wake for the next queue head must never prevent this head's one prompt.
    await this.scheduleCurrentQueueHead("queued-after-head-dispatch").catch(() => {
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
      if (!await this.recordAccepted(baseline, "ambiguous", dispatch)) return false
      void this.options.delivery.count("queue.dispatch_ambiguous")
      this.emitLifecycle({ event: "queue.dispatch_ambiguous", result: "failed", reasonCode: "dispatch_ambiguous" })
      if (!await this.dispatchCurrent(dispatch)) return false
      await this.options.delivery.event({
        type: "error", turnID: dispatch.turnID,
        message: "queued prompt dispatch outcome is unknown; reservation retained: " + errorMessage(error),
      }, { slackOwner: state => ownsDispatchNotice(state, dispatch) }).catch(() => {})
      if (queued.slack && await this.dispatchCurrent(dispatch)) {
        await this.options.delivery.postChunked(
          queued.slack.channel,
          "⚠️ Queued prompt dispatch outcome is unknown; its reservation is retained and it will not be retried automatically.",
          queued.slack.replyTs,
        ).catch(() => {})
      }
      return false
    }
    // The dispatch marker already consumed this queued item atomically. A new
    // follow-up may have been queued while the provider request was pending.
    if (!await this.recordAccepted(baseline, "acknowledged", dispatch)) return true
    void this.options.delivery.count("queue.drained")
    this.emitLifecycle({
      event: "queue.drained", attempt: queued.attempts, result: "succeeded", reasonCode: "dispatch_acknowledged",
    })
    const settings = await this.options.settings().catch(() => undefined)
    if (settings?.streaming) await this.startStreamIfCurrent(dispatch, () => this.options.waitUntil(this.options.startStream(sessionID)))
    return true
  }

  private markAutomationDispatch(owner: AutomationQueueOwner, mark: () => Promise<boolean>): Promise<boolean | "scope_changed"> {
    return this.withLock(async () => await this.options.automation?.scopeMatches(owner) ? mark() : "scope_changed")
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
    if (!(await this.options.store.advance("running"))) {
      await this.options.store.patch({ phase: "running" }).catch(() => {})
    }
    const state = await this.options.store.get()
    if (scheduleRecovery) await this.host.jobs.schedule("recovery:wake", Date.now() + POLL_MS, {
      reservationID: state.budgetReservation?.reservationID,
      reservationDate: state.budgetReservation?.date,
      sessionID: state.sessionID,
      reason: "dispatched-turn-recovery",
    }).catch(() => {})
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
