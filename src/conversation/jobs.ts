import {
  LifecycleCapability,
  type MemoryLimitContext,
  type LifecycleJob,
  type LifecycleJobContext,
  type LifecycleJobOutcome,
} from "agents/lifecycle"
import {
  coalescedConversationJobTime,
  conversationJobDescriptor,
  conversationJobKindForFunction,
  parseConversationJobPayload,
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

/** Lifecycle's durable SQLite queue carries wake/deadline intents, never prompts. */
export class ConversationJobs extends LifecycleCapability {
  constructor(private readonly handlers: ConversationJobHandlers) {
    super("conversation-jobs")
  }

  async onStart(): Promise<void> {
    // Initializes the SDK-owned SQLite queue schema before any transactional push.
    this.lifecycle.jobs.list()
    await this.lifecycle.runInHostContext(() => this.handlers.onStart())
  }

  async schedule(kind: ConversationJobKind, time: number, payload: ConversationJobPayload = {}): Promise<void> {
    const job = conversationJobDescriptor(kind)
    if (!Number.isSafeInteger(time) || time < 0) throw new Error("conversation job time must be an epoch millisecond")
    // Ensure the SDK-owned queue schema exists before publishing an explicit
    // durable intent, including from a transactional legacy bootstrap.
    this.lifecycle.jobs.list()
    const prior = this.lifecycle.jobs.get(job.id)
    // A handler may publish its next deadline while its due row is executing.
    // Never let that already-due row replace the new backoff (which would
    // create a tight retry loop); only preserve a still-future external wake.
    const effectiveTime = coalescedConversationJobTime(prior, { fn: job.fn, time, payload }, Date.now())
    await this.lifecycle.jobs.push({
      id: job.id,
      fn: job.fn,
      // A wake from one source must not delay an already-needed earlier wake.
      time: effectiveTime,
      payload: { ...payload, dueAt: effectiveTime },
      singleflight: true,
      recoveryLoop: true,
      retry: { maxAttempts: 1, baseDelayMs: 100, maxDelayMs: 1000 },
    })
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
    const kind = conversationJobKindForFunction(context.job.fn)
    if (!kind) return undefined
    if (kind === "legacy:bootstrap") {
      return await this.lifecycle.runInHostContext(() => this.handlers.legacyBootstrap(context.job)) as LifecycleJobOutcome
    }
    const payload = parseConversationJobPayload(context.job.payload)
    const handler = conversationJobDescriptor(kind).fn
    return await this.lifecycle.runInHostContext(() => this.handlers[handler]?.(payload)) as LifecycleJobOutcome
  }

  async onJobError(context: LifecycleJobContext, error: unknown): Promise<LifecycleJobOutcome> {
    const kind = conversationJobKindForFunction(context.job.fn)
    if (!kind) return undefined
    if (kind === "legacy:bootstrap" && !this.currentBootstrap(context.job)) return undefined
    const payload = parseConversationJobPayload(context.job.payload)
    return await this.lifecycle.runInHostContext(() => this.handlers.onJobError(kind, payload, error)) as LifecycleJobOutcome
  }

  async onMemoryLimit(context: MemoryLimitContext): Promise<void> {
    await this.lifecycle.runInHostContext(() => this.handlers.onMemoryLimit(context))
  }
}
