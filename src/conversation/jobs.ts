import {
  LifecycleCapability,
  type MemoryLimitContext,
  type LifecycleJob,
  type LifecycleJobContext,
  type LifecycleJobOutcome,
} from "agents/lifecycle"
import { conversationJobsBackend as backend } from "../blood/api-conversation-jobs"
import {
  conversationJobDescriptor,
  parseConversationJobPayload,
  withUnknownRetries,
  type ConversationJobKind,
  type ConversationJobPayload,
} from "./job-descriptors"

export type { ConversationJobKind, ConversationJobPayload } from "./job-descriptors"

export interface ConversationJobHandlers {
  onStart(): Promise<void>
  turnObserve(payload: ConversationJobPayload): Promise<LifecycleJobOutcome>
  admissionRetry(payload: ConversationJobPayload): Promise<LifecycleJobOutcome>
  checkpointRetry(payload: ConversationJobPayload): Promise<LifecycleJobOutcome>
  recoveryWake(payload: ConversationJobPayload): Promise<LifecycleJobOutcome>
  legacyBootstrap(job: LifecycleJob): Promise<LifecycleJobOutcome>
  leaseRenew(payload: ConversationJobPayload): Promise<LifecycleJobOutcome>
  idleClose?(payload: ConversationJobPayload): Promise<LifecycleJobOutcome>
  checkNotify?(payload: ConversationJobPayload): Promise<LifecycleJobOutcome>
  replyDeliver?(payload: ConversationJobPayload): Promise<LifecycleJobOutcome>
  workspaceSync?(payload: ConversationJobPayload): Promise<LifecycleJobOutcome>
  automationRun?(payload: ConversationJobPayload): Promise<LifecycleJobOutcome>
  githubReviewRun?(payload: ConversationJobPayload): Promise<LifecycleJobOutcome>
  harnessFeedbackVerify?(payload: ConversationJobPayload): Promise<LifecycleJobOutcome>
  onJobError(kind: ConversationJobKind, payload: ConversationJobPayload, error: unknown): Promise<LifecycleJobOutcome>
  onMemoryLimit(context: MemoryLimitContext): Promise<void>
}

type PayloadJobHandler = Exclude<keyof ConversationJobHandlers, "legacyBootstrap" | "onStart" | "onJobError" | "onMemoryLimit">

/** Lifecycle's durable SQLite queue carries wake/deadline intents, never prompts. */
export class ConversationJobs extends LifecycleCapability {
  constructor(private readonly handlers: ConversationJobHandlers) {
    super("conversation-jobs")
  }

  override async onStart(): Promise<void> {
    // Initializes the SDK-owned SQLite queue schema before any transactional push.
    this.lifecycle.jobs.list()
    await this.lifecycle.runInHostContext(() => this.handlers.onStart())
  }

  async schedule(kind: ConversationJobKind, time: number, payload: ConversationJobPayload = {}): Promise<void> {
    const validation = backend.conversationJobsScheduleValidate(kind, time)
    if (!validation.ok) throw new Error(validation.error)
    // Ensure the SDK-owned queue schema exists before publishing an explicit
    // durable intent, including from a transactional legacy bootstrap.
    this.lifecycle.jobs.list()
    const prior = this.lifecycle.jobs.get(validation.id)
    // A handler may publish its next deadline while its due row is executing.
    // Never let that already-due row replace the new backoff (which would
    // create a tight retry loop); only preserve a still-future external wake.
    const plan = backend.conversationJobsSchedulePlan({
      kind,
      time,
      payload,
      prior,
      now: Date.now(),
    })
    if (!plan.ok) throw new Error(plan.error)
    await this.lifecycle.jobs.push(plan.job)
  }

  async cancel(kind: ConversationJobKind): Promise<void> {
    await this.lifecycle.jobs.cancel(conversationJobDescriptor(kind).id)
  }

  /** The SDK guards its own completion, not writes made inside a callback.
   * Compare the delivered row before normalizing any payload fields. */
  currentBootstrap(job: LifecycleJob): ConversationJobPayload | undefined {
    const current = this.lifecycle.jobs.get("legacy:bootstrap")
    if (!current || current.id !== job.id || current.fn !== job.fn || current.time !== job.time ||
      current.createdAt !== job.createdAt || JSON.stringify(current.payload) !== JSON.stringify(job.payload)) return
    return parseConversationJobPayload(current.payload)
  }

  getPayload(kind: ConversationJobKind): ConversationJobPayload | undefined {
    const job = this.lifecycle.jobs.get(conversationJobDescriptor(kind).id)
    return job ? parseConversationJobPayload(job.payload) : undefined
  }

  has(kind: ConversationJobKind): boolean {
    return this.lifecycle.jobs.get(conversationJobDescriptor(kind).id) !== undefined
  }

  async runHostTask<T>(task: () => Promise<T>): Promise<T> {
    return await this.lifecycle.runInHostContext(task) as T
  }

  trackAlarmWork(work: Promise<unknown>): void {
    this.lifecycle.trackAlarmWork(work)
  }

  async onJob(context: LifecycleJobContext): Promise<LifecycleJobOutcome> {
    const plan = backend.conversationJobsDispatchPlan(context.job.fn, context.job.payload)
    if (!plan.matched) return undefined
    if (plan.kind === "legacy:bootstrap") {
      return await this.lifecycle.runInHostContext(() => this.handlers.legacyBootstrap(context.job)) as LifecycleJobOutcome
    }
    const handler = plan.handler as PayloadJobHandler
    const payload = withUnknownRetries(plan.payload as ConversationJobPayload, context.job.payload)
    return await this.lifecycle.runInHostContext(() => this.handlers[handler]?.(payload)) as LifecycleJobOutcome
  }

  async onJobError(context: LifecycleJobContext, error: unknown): Promise<LifecycleJobOutcome> {
    const plan = backend.conversationJobsDispatchPlan(context.job.fn, context.job.payload)
    if (!plan.matched) return undefined
    if (plan.kind === "legacy:bootstrap" && !this.currentBootstrap(context.job)) return undefined
    const payload = withUnknownRetries(plan.payload as ConversationJobPayload, context.job.payload)
    return await this.lifecycle.runInHostContext(() => this.handlers.onJobError(plan.kind, payload, error)) as LifecycleJobOutcome
  }

  async onMemoryLimit(context: MemoryLimitContext): Promise<void> {
    await this.lifecycle.runInHostContext(() => this.handlers.onMemoryLimit(context))
  }
}
