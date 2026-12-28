import { admissionDeadline, afterDrain, checkpointDeadline, wake, Wake } from "../blood/conversation-wakes"
import { workBackend as backend } from "../blood/api-work"
import { prepareLifecycleJob } from "./lifecycle-handlers"
import { isContainerIdleRecord } from "./idle-state"
import type { RecoverySchedulerEvidence } from "../recovery"
import type { MemoryLimitContext, LifecycleJob, LifecycleJobOutcome } from "agents/lifecycle"
import { ConversationJobs, type ConversationJobKind, type ConversationJobPayload } from "./jobs"
import { decideJobClaim } from "./dispatcher"
import { CONTROL_PREFIXES } from "./control-receipts"
import { TURN_DEADLINE_CLOCK_KEY } from "./turn-deadline-clock"
import { QUOTA_STOP_PENDING } from "./quota-stop"
import { SESSION_RECHECK } from "./session-recheck"
import { TURN_ARCHIVE_PREFIXES } from "../turn-receipts"
import { PERMISSION_DECISION_PREFIX } from "../accountability/permission-receipts"
import { DELEGATION_EVENT_PREFIX, DELEGATION_RECORD_PREFIX } from "../delegation-ledger"
import { ANSWER_INTENT_PREFIX, ANSWER_RECEIPT_PREFIX } from "./answer-receipts"
import { ConversationStore, type ConversationState } from "../state"
import { LEGACY_ALARM_MIGRATION_KEY, type LegacyAlarmMigration } from "./job-state"
import { logEvent } from "../log"
import { withSpan } from "../telemetry"

const POLL_MS = 2000
const CHECKPOINT_RETRY_MS = 30_000
const RESET_CLOCK_KEYS = new Set(["containerIdle", TURN_DEADLINE_CLOCK_KEY, SESSION_RECHECK, QUOTA_STOP_PENDING])
const RESET_KEY_PREFIXES = ["tombstones:", ...TURN_ARCHIVE_PREFIXES, ...CONTROL_PREFIXES, PERMISSION_DECISION_PREFIX,
  DELEGATION_RECORD_PREFIX, DELEGATION_EVENT_PREFIX, ANSWER_RECEIPT_PREFIX, ANSWER_INTENT_PREFIX]

type DomainOutcome = { rescheduleAt: number } | undefined
type DomainWork = (payload: ConversationJobPayload) => Promise<DomainOutcome>

/** Retry jobs share the scheduler's poll interval and observe activity only when due. */
export function retryWork(host: {
  store: ConversationStore
  current(payload: ConversationJobPayload): Promise<boolean>
  upgrade(): Promise<boolean>
  busy(step: Wake): boolean
  drain(): Promise<boolean>
  retry(): Promise<boolean>
}): Pick<ConversationSchedulerOptions["work"], "admissionRetry" | "checkpointRetry"> {
  return {
    async admissionRetry(payload) {
      if (wake(Wake.Current, Boolean(await host.current(payload))) === Wake.Stop ||
        wake(Wake.Upgrade, Boolean(await host.upgrade())) === Wake.Stop) return undefined
      const state = await host.store.get()
      const due = admissionDeadline(state, payload)
      if (due === undefined) return undefined
      const step = wake(Wake.AdmissionEarly, Date.now() < due)
      if (step === Wake.Keep) return { rescheduleAt: due }
      if (host.busy(step)) return { rescheduleAt: Date.now() + POLL_MS }
      await host.drain()
      return afterDrain(await host.store.get(), payload, POLL_MS)
    },

    async checkpointRetry(payload) {
      if (wake(Wake.Current, Boolean(await host.current(payload))) === Wake.Stop ||
        wake(Wake.Upgrade, Boolean(await host.upgrade())) === Wake.Stop) return undefined
      const state = await host.store.get()
      const deadline = checkpointDeadline(state)
      if (!deadline) return undefined
      if (deadline.patch) await host.store.patch({ checkpointRetryAt: deadline.due })
      if (wake(Wake.CheckpointEarly, Date.now() < deadline.due) === Wake.Keep) return { rescheduleAt: deadline.due }
      if (host.busy(wake(Wake.Phase, (state.phase ?? "idle") === "idle"))) return { rescheduleAt: Date.now() + POLL_MS }
      await host.retry()
      return undefined
    },
  }
}

export interface ConversationSchedulerOptions {
  storage: DurableObjectStorage
  store: ConversationStore
  waitUntil(promise: Promise<unknown>): void
  adoptLeaseIfNeeded(): Promise<void>
  work: {
    turnObserve: DomainWork
    admissionRetry: DomainWork
    checkpointRetry: DomainWork
    recoveryWake: DomainWork
    leaseRenew: DomainWork
    idleClose?: DomainWork
    checkNotify?: DomainWork
    replyDeliver?: DomainWork
    workspaceSync?: DomainWork
    automationRun?: DomainWork
    githubReviewRun?: DomainWork
    harnessFeedbackVerify?: DomainWork
  }
  replyWake?(): Promise<number | undefined>
  automationWake?(): Promise<{ at: number; automationRuleID: string; automationRevision: number } | undefined>
  automationDeliveryWake?(): Promise<number | undefined>
  githubReviewWake?(): Promise<number | undefined>
}

/** Owns the Lifecycle job capability and conversation-side durable job fences. */
export class ConversationScheduler {
  readonly capability: ConversationJobs
  private jobEpoch = 0
  private readonly active = new Set<ConversationJobKind>()

  constructor(private readonly options: ConversationSchedulerOptions) {
    this.capability = new ConversationJobs({
      onStart: () => this.installLegacyAlarmBootstrap(),
      turnObserve: (payload) => this.handoff("turn:observe", payload, () => options.work.turnObserve(payload)),
      admissionRetry: (payload) => this.handoff("admission:retry", payload, () => options.work.admissionRetry(payload)),
      checkpointRetry: (payload) => this.handoff("checkpoint:retry", payload, () => options.work.checkpointRetry(payload)),
      recoveryWake: (payload) => this.handoff("recovery:wake", payload, () => options.work.recoveryWake(payload)),
      legacyBootstrap: (job) => this.runLegacyAlarmBootstrap(job),
      leaseRenew: (payload) => this.handoff("lease:renew", payload, () => this.renewLease(payload)),
      idleClose: (payload) => this.handoff("container:idle", payload, () => options.work.idleClose?.(payload) ?? Promise.resolve(undefined)),
      checkNotify: (payload) => this.handoff("check:notify", payload, () => options.work.checkNotify?.(payload) ?? Promise.resolve(undefined)),
      replyDeliver: (payload) => this.handoff("reply:deliver", payload, () => options.work.replyDeliver?.(payload) ?? Promise.resolve(undefined)),
      workspaceSync: (payload) => this.handoff("workspace:sync", payload, () => options.work.workspaceSync?.(payload) ?? Promise.resolve(undefined)),
      automationRun: (payload) => this.handoff("automation:run", payload, () => options.work.automationRun?.(payload) ?? Promise.resolve(undefined)),
      githubReviewRun: (payload) => this.handoff("github-review:run", payload, () => options.work.githubReviewRun?.(payload) ?? Promise.resolve(undefined)),
      harnessFeedbackVerify: (payload) => this.handoff("harness-feedback:verify", payload, () => options.work.harnessFeedbackVerify?.(payload) ?? Promise.resolve(undefined)),
      onJobError: (kind, payload, error) => this.handleJobError(kind, payload, error),
      onMemoryLimit: (context) => this.onMemoryLimit(context),
    })
  }

  get activeCount(): number {
    return this.active.size
  }

  hasActiveOtherThan(...ignored: ConversationJobKind[]): boolean {
    return [...this.active].some((active) => !ignored.includes(active))
  }

  async epoch(): Promise<number> {
    if (this.jobEpoch > 0) return this.jobEpoch
    const stored = await this.options.storage.get<number>("conversationJobEpoch")
    this.jobEpoch = Number.isSafeInteger(stored) && (stored as number) > 0 ? stored as number : 1
    if (stored === undefined) await this.options.storage.put("conversationJobEpoch", this.jobEpoch)
    return this.jobEpoch
  }

  async schedule(
    kind: ConversationJobKind,
    at: number,
    payload: Omit<ConversationJobPayload, "epoch" | "dueAt"> = {},
    allowSealed = false,
  ): Promise<void> {
    const epoch = await this.epoch()
    if (!allowSealed && await this.options.storage.get<boolean>("lifecycleJobsSealed")) {
      throw new Error("conversation recovery jobs are sealed after an alarm memory limit")
    }
    await this.capability.schedule(kind, at, { ...payload, epoch, dueAt: at })
  }

  /** An automatic recovery is a fallback, not permission to shorten a
   * backoff or replace a live observation claim. The observer resumes the
   * dispatched phase itself once the original deadline arrives. */
  async restoreDispatchedObservation(payload: ConversationJobPayload): Promise<void> {
    await this.options.storage.transaction(async tx => {
      if (await tx.get<number>("conversationJobEpoch") !== payload.epoch) return
      const state = await tx.get<ConversationState>("state")
      if (!state) return
      const hold = state.budgetReservation
      if (!hold?.dispatched || hold.reservationID !== payload.reservationID ||
        hold.date !== payload.reservationDate || state.sessionID !== payload.sessionID) return
      const pending = this.capability.getPayload("turn:observe")
      if (payload.reason !== "operator-recovery-retry" && sameDispatchWake(pending, payload)) return
      await this.schedule("turn:observe", Date.now() + POLL_MS, {
        sessionID: payload.sessionID, reservationID: hold.reservationID, reservationDate: hold.date,
        reason: "recovery-wake-observation",
      })
    })
  }

  cancel(kind: ConversationJobKind): Promise<void> {
    return this.capability.cancel(kind)
  }

  has(kind: ConversationJobKind): boolean {
    return this.capability.has(kind)
  }

  isCurrent(payload: ConversationJobPayload): Promise<boolean> {
    return this.epoch().then((epoch) => payload.epoch === epoch)
  }

  /** Capture the old physical alarm before Lifecycle can replace its alarm source. */
  async captureLegacyAlarmMigration(alarmEntry: boolean): Promise<void> {
    await this.options.storage.transaction(async (txn) => {
      if (await txn.get<LegacyAlarmMigration>(LEGACY_ALARM_MIGRATION_KEY)) return
      // Read and write under one local transaction so SDK startup cannot
      // replace an old alarm between observing it and publishing the marker.
      const physicalAlarm = await txn.getAlarm()
      const dueAt = physicalAlarm ?? (alarmEntry ? Date.now() : null)
      await txn.put<LegacyAlarmMigration>(LEGACY_ALARM_MIGRATION_KEY, {
        version: 1,
        dueAt,
        scheduled: false,
        consumed: dueAt === null,
      })
    })
  }

  private async restoreReplyWakes(): Promise<void> {
    const replyAt = await this.options.replyWake?.()
    if (replyAt !== undefined && !await this.options.storage.get<boolean>("lifecycleJobsSealed") && !this.capability.has("reply:deliver")) await this.schedule("reply:deliver", Math.max(Date.now(), replyAt))
    const deliveryAt = await this.options.automationDeliveryWake?.()
    if (deliveryAt !== undefined && !await this.options.storage.get<boolean>("lifecycleJobsSealed") && !this.capability.has("reply:deliver")) await this.schedule("reply:deliver", Math.max(Date.now(), deliveryAt))
  }
  private async installLegacyAlarmBootstrap(): Promise<void> {
    await this.epoch()
    if (!await this.options.storage.get<boolean>("lifecycleJobsSealed")) await this.restoreAutomationWake(await this.epoch(), "automation-startup-recovery")
    if (!await this.options.storage.get<boolean>("lifecycleJobsSealed")) await this.restoreGithubReviewWake(await this.epoch(), "github-review-startup-recovery")
    await this.restoreReplyWakes()
    await this.options.storage.transaction(async (txn) => {
      const migration = await txn.get<LegacyAlarmMigration>(LEGACY_ALARM_MIGRATION_KEY)
      if (!migration || migration.version !== 1 || migration.dueAt === null ||
        migration.scheduled || migration.consumed || await txn.get<boolean>("lifecycleJobsSealed")) return
      const dueAt = Math.max(Date.now(), migration.dueAt)
      await this.schedule("legacy:bootstrap", dueAt, { reason: "legacy-alarm-bootstrap", claimID: crypto.randomUUID() })
      await txn.put<LegacyAlarmMigration>(LEGACY_ALARM_MIGRATION_KEY, { ...migration, dueAt, scheduled: true })
    })
    await this.options.adoptLeaseIfNeeded()
  }

  private async runLegacyAlarmBootstrap(job: LifecycleJob): Promise<LifecycleJobOutcome> {
    return this.options.storage.transaction(async txn => {
      const current = this.capability.currentBootstrap(job)
      if (!current) return undefined
      const epoch = await txn.get<number>("conversationJobEpoch")
      if (!epoch || epoch !== current.epoch) return undefined
      const migration = await txn.get<LegacyAlarmMigration>(LEGACY_ALARM_MIGRATION_KEY)
      const decision = prepareLifecycleJob({
        kind: "legacy:bootstrap", token: job.id, time: current.dueAt ?? -1, payload: job.payload,
      }, {
        epoch, currentToken: job.id, now: Date.now(), migration,
        sealed: await txn.get<boolean>("lifecycleJobsSealed") === true, receipt: "new",
      })
      if (decision.action === "defer") return { rescheduleAt: decision.rescheduleAt }
      if (!("consumed" in decision)) {
        // Retrying malformed durable input cannot repair it. Keep the source
        // marker unconsumed and report the refusal instead of looping.
        await this.options.store.patch({ lifecycleJobError: {
          kind: job.id, message: "Invalid legacy bootstrap delivery or marker", at: Date.now(),
        } })
        return undefined
      }
      if (decision.action === "bootstrap") await this.rehydrateConversationJobs()
      await txn.put(LEGACY_ALARM_MIGRATION_KEY, decision.consumed)
      // Remove the exact SDK row alongside its receipt. A lost handler reply
      // must not leave a live retry after the local transaction commits.
      await this.capability.cancel("legacy:bootstrap")
      return undefined
    })
  }

  /**
   * A lease renewal holds a container slot, so it first reconciles the work it is
   * holding the slot for. Without this, a lost wake row leaves a running
   * container that no job is able to close, and the lease renews forever.
   */
  private async renewLease(payload: ConversationJobPayload): Promise<DomainOutcome> {
    await this.rehydrateConversationJobs()
    await this.reportHeldSlot()
    return this.options.work.leaseRenew(payload)
  }

  /**
   * Bounded evidence for a slot that keeps renewing while its turn is not idle:
   * an operator otherwise sees a lease and a deferred close, and nothing about
   * what refuses to release it.
   */
  private async reportHeldSlot(): Promise<void> {
    const state = await this.options.store.get()
    const phase = state.phase ?? "idle"
    if (phase === "idle") return
    const observation = this.capability.getPayload("turn:observe")
    const claims = await this.options.storage.get<Record<string, { until?: number }>>("conversationJobClaims")
    logEvent("lease.held", {
      phase,
      observation: observation !== undefined,
      observationEpoch: observation?.epoch,
      currentEpoch: await this.epoch(),
      observationDueAt: observation?.dueAt,
      observationReason: observation?.reason,
      claimUntil: claims?.["turn:observe"]?.until,
      activeJobs: this.activeCount,
      recovery: this.capability.has("recovery:wake"),
      sealed: await this.options.storage.get<boolean>("lifecycleJobsSealed") === true,
      dispatched: state.budgetReservation?.dispatched === true,
      ...ownedWork(state),
      settlement: state.settlementError !== undefined,
      closed: state.closedTurn !== undefined,
      session: state.sessionID !== undefined,
    })
  }

  /** Recreate lost SDK wake rows from durable domain state; no external I/O. */
  private async rehydrateConversationJobs(): Promise<void> {
    const epoch = await this.epoch()
    if (await this.options.storage.get<boolean>("lifecycleJobsSealed")) return
    const state = await this.options.store.get()
    await repairQueuedPhase(this.options.store, state)
    const phase = state.phase ?? "idle"
    if (!this.capability.has("turn:observe") && needsObservation(state)) {
      await this.schedule("turn:observe", Date.now(), {
        reservationID: state.budgetReservation?.reservationID,
        reservationDate: state.budgetReservation?.date,
        sessionID: state.sessionID,
        reason: "startup-rehydrate",
      })
    }
    if (!this.capability.has("recovery:wake") && phase === "admitting" && !state.budgetReservation?.dispatched) {
      await this.schedule("recovery:wake", Date.now() + POLL_MS, {
        ...(state.admissionID ? { admissionID: state.admissionID } : {}),
        reason: "stale-admission-recovery",
      })
    }
    const queued = state.queue?.[0]
    if (queued && !this.capability.has("admission:retry")) {
      await this.schedule("admission:retry", queued.nextAttemptAt ?? Date.now(), {
        queueID: queued.id,
        reason: "queued-admission",
      })
    }
    if (state.checkpointPending && !this.capability.has("checkpoint:retry")) {
      const retryAt = state.checkpointRetryAt ?? Date.now() + CHECKPOINT_RETRY_MS
      if (!state.checkpointRetryAt) await this.options.store.patch({ checkpointRetryAt: retryAt })
      await this.schedule("checkpoint:retry", retryAt, { reason: "checkpoint-retry" })
    }
    // Keep the local cache synchronized if a prior instance committed a reset epoch.
    this.jobEpoch = epoch
  }

  private async onMemoryLimit(context: MemoryLimitContext): Promise<void> {
    if (!context.sealed) return
    const message = "lifecycle recovery sealed after repeated alarm memory limits"
    await this.options.storage.transaction(async (txn) => {
      await txn.put("lifecycleJobsSealed", true)
      const state = await txn.get<ConversationState>("state")
      if (state) await txn.put("state", {
        ...state,
        lifecycleJobsSealed: true,
        lifecycleJobError: { kind: "memory-limit", message, at: Date.now() },
      })
    })
  }

  /** Authoritative local evidence for the narrowly scoped sealed-idle retry. */
  async evidence(): Promise<RecoverySchedulerEvidence> {
    const state = await this.options.store.get()
    return {
      sealed: await this.options.storage.get<boolean>("lifecycleJobsSealed") === true,
      epoch: await this.options.storage.get<number>("conversationJobEpoch") ?? await this.epoch(),
      checkpointPending: state.checkpointPending === true,
      ...(state.checkpointRetryAt === undefined ? {} : { checkpointRetryAt: state.checkpointRetryAt }),
      idleIntent: await this.options.storage.get<unknown>("containerIdle"),
      leaseIntent: await this.options.storage.get<unknown>("containerLease"),
      claims: await this.options.storage.get<unknown>("conversationJobClaims"),
      activeJobs: this.activeCount,
      pendingUpgrade: await this.options.storage.get<unknown>("runtimeUpgradePending") !== undefined,
    }
  }

  /** No provider/financial I/O. Roll back both unsealing and jobs on any failure. */
  async resumeSealedIdle(expected: RecoverySchedulerEvidence, expectedState: ConversationState): Promise<void> {
    const nextEpoch = expected.epoch + 1
    if (!Number.isSafeInteger(nextEpoch)) throw new Error("conversation job epoch is exhausted")
    await this.options.storage.transaction(async (txn) => {
      if (await txn.get<number>("conversationJobEpoch") !== expected.epoch) throw new Error("sealed recovery epoch changed")
      const current = await this.evidence()
      const state = await this.options.store.get()
      if (!expected.sealed || JSON.stringify(current) !== JSON.stringify(expected) ||
        JSON.stringify(state) !== JSON.stringify(expectedState)) {
        throw new Error("sealed recovery evidence changed")
      }
      for (const kind of ["turn:observe", "admission:retry", "checkpoint:retry", "recovery:wake", "legacy:bootstrap", "lease:renew", "container:idle", "reply:deliver", "workspace:sync", "automation:run", "github-review:run", "harness-feedback:verify"] as const) {
        await this.capability.cancel(kind)
      }
      await txn.put("conversationJobEpoch", nextEpoch)
      await txn.delete("conversationJobClaims")
      await txn.delete("lifecycleJobsSealed")
      await txn.put("state", { ...state, lifecycleJobsSealed: false, lifecycleJobError: undefined })
      await txn.put<LegacyAlarmMigration>(LEGACY_ALARM_MIGRATION_KEY, {
        version: 1, dueAt: null, scheduled: false, consumed: true,
      })
      const replyAt = await this.options.replyWake?.()
      if (replyAt !== undefined) {
        const at = Math.max(Date.now(), replyAt)
        await this.capability.schedule("reply:deliver", at, { epoch: nextEpoch, dueAt: at, reason: "sealed-idle-recovery" })
      }
      if (state.checkpointPending) {
        const at = Math.max(Date.now(), state.checkpointRetryAt ?? Date.now())
        await this.capability.schedule("checkpoint:retry", at, { epoch: nextEpoch, dueAt: at, reason: "sealed-idle-recovery" })
      }
      if (isContainerIdleRecord(current.idleIntent)) {
        const at = Math.max(Date.now(), current.idleIntent.dueAt)
        await this.capability.schedule("container:idle", at, {
          epoch: nextEpoch, dueAt: at, idleID: current.idleIntent.id,
          runtimeGeneration: current.idleIntent.generation, reason: "sealed-idle-recovery",
        })
      }
      if (current.leaseIntent !== undefined) {
        const at = Date.now()
        await this.capability.schedule("lease:renew", at, { epoch: nextEpoch, dueAt: at, reason: "sealed-idle-recovery" })
      }
      await this.restoreAutomationWake(nextEpoch, "sealed-idle-recovery")
      await this.restoreGithubReviewWake(nextEpoch, "sealed-idle-recovery")
    })
    this.jobEpoch = nextEpoch
  }

  async reset(): Promise<void> {
    const epoch = await this.epoch()
    const nextEpoch = epoch + 1
    await this.options.storage.transaction(async () => {
      await this.options.storage.put("conversationJobEpoch", nextEpoch)
      await this.capability.cancel("turn:observe")
      await this.capability.cancel("admission:retry")
      await this.capability.cancel("checkpoint:retry")
      await this.capability.cancel("recovery:wake")
      await this.capability.cancel("legacy:bootstrap")
      await this.capability.cancel("lease:renew")
      await this.capability.cancel("container:idle")
      await this.capability.cancel("check:notify")
      await this.capability.cancel("reply:deliver")
      await this.capability.cancel("automation:run")
      await this.capability.cancel("github-review:run")
      await this.options.storage.put<LegacyAlarmMigration>(LEGACY_ALARM_MIGRATION_KEY, {
        version: 1,
        dueAt: null,
        scheduled: false,
        consumed: true,
      })
      const stored = await this.options.storage.list()
      for (const key of stored.keys()) {
        if (key === "conversationJobEpoch") continue
        if (RESET_CLOCK_KEYS.has(key) || key === "state" || key === "seq" || key === "events" || key === "controlToken" ||
          key === "snapshot" || key === "containerImageVariant" || key === "runtimeUpgradePending" ||
          key === "runtimeUpgradeCompletion" || key === "conversationJobClaims" || key === "lifecycleJobsSealed" ||
          RESET_KEY_PREFIXES.some(prefix => key.startsWith(prefix))) {
          await this.options.storage.delete(key)
        }
      }
    })
    this.jobEpoch = nextEpoch
  }

  /** Reconcile the single durable automation wake with its current rule revision. */
  private async restoreAutomationWake(epoch: number, reason: string): Promise<void> {
    const readWake = this.options.automationWake
    if (!readWake) return
    const wake = await readWake()
    const current = this.capability.getPayload("automation:run")
    if (!wake) {
      if (current) await this.capability.cancel("automation:run")
      return
    }
    const at = Math.max(Date.now(), wake.at)
    if (current?.automationRuleID === wake.automationRuleID && current.automationRevision === wake.automationRevision && current.dueAt === at) return
    if (current) await this.capability.cancel("automation:run")
    await this.capability.schedule("automation:run", at, {
      epoch,
      dueAt: at,
      automationRuleID: wake.automationRuleID,
      automationRevision: wake.automationRevision,
      reason,
    })
  }

  /** Recreate the single durable GitHub review wake from its persisted domain state. */
  private async restoreGithubReviewWake(epoch: number, reason: string): Promise<void> {
    const readWake = this.options.githubReviewWake
    if (!readWake) return
    const wakeAt = await readWake()
    const current = this.capability.getPayload("github-review:run")
    if (wakeAt === undefined) {
      if (current) await this.capability.cancel("github-review:run")
      return
    }
    const at = Math.max(Date.now(), wakeAt)
    if (current?.epoch === epoch && current.dueAt !== undefined) return
    if (current) await this.capability.cancel("github-review:run")
    await this.capability.schedule("github-review:run", at, { epoch, dueAt: at, reason })
  }

  private async handoff(
    kind: ConversationJobKind,
    payload: ConversationJobPayload,
    work: () => Promise<DomainOutcome>,
  ): Promise<LifecycleJobOutcome> {
    if (!(await this.isCurrent(payload))) return undefined
    if (this.active.has(kind)) return { rescheduleAt: Date.now() + POLL_MS }
    const now = Date.now()
    const claimID = crypto.randomUUID()
    const epoch = payload.epoch!
    const decision = await this.options.storage.transaction(async (txn) => {
      const claims = await txn.get<Record<string, { epoch: number; claimID: string; until: number }>>("conversationJobClaims") ?? {}
      const current = decideJobClaim({
        currentEpoch: await txn.get<number>("conversationJobEpoch"), epoch,
        sealed: await txn.get<boolean>("lifecycleJobsSealed") === true,
        claim: claims[kind], now, claimID, leaseMs: 120_000,
      })
      if (current.kind !== "claimed") return current
      claims[kind] = current.claim
      await txn.put("conversationJobClaims", claims)
      await this.capability.schedule(kind, current.claim.until, { ...payload, epoch, claimID, dueAt: current.claim.until })
      return current
    })
    if (decision.kind === "stale") return undefined
    if (decision.kind === "active") return { rescheduleAt: decision.until }

    this.active.add(kind)
    const task = this.capability.runHostTask(async () => {
      let outcome: DomainOutcome
      let failure: unknown
      try {
        outcome = await withSpan("conversation.job", () => work(), { kind })
      } catch (error) {
        // A bounded reason on both spans and logs keeps exception text private.
        await withSpan("conversation.job.failed", (span) => {
          span.setAttribute("kind", kind)
          span.setAttribute("error.type", jobFailureReason(error))
        })
        failure = error
      }
      try {
        await this.options.storage.transaction(async (txn) => {
          if (await txn.get<number>("conversationJobEpoch") !== epoch) return
          const claims = await txn.get<Record<string, { epoch: number; claimID: string; until: number }>>("conversationJobClaims") ?? {}
          if (claims[kind]?.claimID !== claimID || claims[kind]?.epoch !== epoch) return
          delete claims[kind]
          await txn.put("conversationJobClaims", claims)
          const state = await txn.get<ConversationState>("state")
          const jobPayload = this.capability.getPayload(kind)
          if (jobPayload?.claimID === claimID) {
            await this.capability.cancel(kind)
            const retryAt = failure ? failureRetryAt(kind, failure, state) : outcome?.rescheduleAt
            if (retryAt !== undefined) await this.schedule(kind, Math.max(Date.now(), retryAt), payload)
          }
          if (state) {
            const lifecycleJobError = failure
              ? { kind, message: "job failed; owned work remains pending", at: Date.now() }
              : state.lifecycleJobError?.kind === kind ? undefined : state.lifecycleJobError
            await txn.put("state", { ...state, lifecycleJobError })
          }
        })
      } catch (error) {
        console.warn("conversation lifecycle handoff completion failed", { kind, reason: jobFailureReason(error) })
      } finally {
        this.active.delete(kind)
      }
      if (failure) throw failure
    })
    this.options.waitUntil(task.catch((error) => {
      console.warn("conversation lifecycle handoff failed", { kind, reason: jobFailureReason(error) })
    }))
    this.capability.trackAlarmWork(task)
    return undefined
  }

  private async handleJobError(
    kind: ConversationJobKind,
    payload: ConversationJobPayload,
    _error: unknown,
  ): Promise<LifecycleJobOutcome> {
    if (!(await this.isCurrent(payload))) return undefined
    console.warn("conversation lifecycle job failed", { kind, reason: jobFailureReason(_error) })
    await this.options.store.patch({ lifecycleJobError: { kind, message: "job failed; owned work remains pending", at: Date.now() } })
    // Retain the existing owner and work; SDK retries are disabled so a failed
    // wake is retried only by this bounded domain backoff.
    return { rescheduleAt: Date.now() + 30_000 }
  }
}

/**
 * When a failed job may run again.
 *
 * A job retries while it still owns work. Retrying one that owns none is how a
 * single failure becomes an alarm loop: every wake prepares a runtime, fails the
 * same way and renews the lease, so the conversation can never go quiet.
 */
export function failureRetryAt(
  kind: ConversationJobKind,
  failure: unknown,
  state: ConversationState | undefined,
): number | undefined {
  const retry = backend.schedulerObservationRetry({
    kind,
    reason: jobFailureReason(failure),
    state: state ? observationWork(state, "retry") : null,
  })
  if (!retry) return undefined
  return Date.now() + 30_000
}

// Retry checks only for work. Rehydration also checks the terminal fences below.
function observationWork(state: ConversationState, check: "retry" | "rehydrate") {
  if (!state || typeof state !== "object" || "toJSON" in state) return state
  const reservation = state.budgetReservation
  const budgetReservation = reservation && typeof reservation === "object" && !("toJSON" in reservation)
    ? { dispatched: reservation.dispatched } : reservation
  const work = { phase: state.phase, budgetReservation }
  return check === "retry" ? work : { ...work, closedTurn: state.closedTurn, settlementError: state.settlementError }
}

/** What the state still owns, independent of the phase that reports it. */
function ownedWork(state: ConversationState): { queueDepth: number; prompts: number; checkpointPending: boolean } {
  return backend.schedulerOwnedWork<{ queueDepth: number; prompts: number; checkpointPending: boolean }>(state)
}

/**
 * A queued phase with no queue owns nothing: whatever drained it also failed to
 * leave the phase, so no admission retry exists and nothing returns it to idle.
 */
async function repairQueuedPhase(store: ConversationStore, state: ConversationState): Promise<void> {
  if ((state.phase ?? "idle") === "queued" && !state.queue?.[0]) await store.advance("idle")
}

/**
 * A rehydrated turn is observable only while it is dispatched, running or
 * settling, and never once it was closed for a lost session: a wake (a lease
 * renewal is enough) would otherwise re-arm the settlement it just performed.
 */
function needsObservation(state: ConversationState): boolean {
  return backend.schedulerNeedsObservation(observationWork(state, "rehydrate"))
}

/** A bounded reason for a failed job: never the raw message. */
export function jobFailureReason(error: unknown): string {
  return backend.jobFailureReason(displayError(error))
}

function displayError(error: unknown): string {
  if (error instanceof Error) return error.message
  try { return JSON.stringify(error) } catch { return String(error) }
}

function sameDispatchWake(pending: ConversationJobPayload | undefined, payload: ConversationJobPayload) {
  return pending && pending.epoch === payload.epoch && pending.sessionID === payload.sessionID &&
    pending.reservationID === payload.reservationID && pending.reservationDate === payload.reservationDate
}
