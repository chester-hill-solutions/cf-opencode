import {
  LifecycleCapability,
  type LifecycleJobContext,
  type LifecycleJobOutcome,
} from "agents/lifecycle"
import { backend } from "../blood/backend"
import { formatSse, type ConversationEvent } from "../events"

export interface EventReplayEntry {
  seq: number
  event: ConversationEvent
}

/** Durable replay input. Appending and sequencing remain owned by ConversationStore. */
export interface EventReplayStore {
  oldestSeq(): Promise<number | undefined>
  eventsAfter(lastID: number): Promise<EventReplayEntry[]>
}

/** HTTP/SSE subscribers and heartbeat scheduling; no runtime or container access. */
export class ConversationEventStream extends LifecycleCapability {
  private readonly store: EventReplayStore
  private readonly constants = backend.eventStreamConstants()
  private readonly subscribers = new Set<ReadableStreamDefaultController<Uint8Array>>()
  private heartbeatTail: Promise<void> = Promise.resolve()

  constructor(store: EventReplayStore) {
    super("event-stream")
    this.store = store
  }

  /** Process-local subscribers disappear on eviction, so discard orphaned heartbeats. */
  async onStart(): Promise<void> {
    await this.lifecycle.jobs.cancel(this.constants.heartbeatJobID)
  }

  async open(request: Request): Promise<Response> {
    const lastID = backend.eventStreamLastEventId(request.headers.get("last-event-id"))
    const oldest = await this.store.oldestSeq()
    const replay = await this.store.eventsAfter(lastID)
    const encoder = new TextEncoder()
    let ref: ReadableStreamDefaultController<Uint8Array> | undefined
    const plan = backend.eventStreamOpenPlan({
      lastID,
      oldestPresent: oldest !== undefined,
      oldest: oldest ?? 0,
      replay,
    })

    const stream = new ReadableStream<Uint8Array>({
      start: (controller) => {
        ref = controller
        for (const chunk of plan.chunks) controller.enqueue(encoder.encode(chunk))
        this.subscribers.add(controller)
        void this.reconcileHeartbeat().catch(() => {
          this.drop(controller, true)
          void this.reconcileHeartbeat().catch(() => {})
        })
      },
      cancel: async () => {
        if (ref) this.drop(ref, false)
        await this.reconcileHeartbeat().catch(() => {})
      },
    }, {
      // The slow-subscriber limit is measured in bytes, so make
      // desiredSize byte-based instead of the default chunk count.
      highWaterMark: 0,
      size: (chunk) => chunk?.byteLength ?? 0,
    })

    const responsePlan = backend.eventStreamResponsePlan()
    const response = new Response(stream, {
      status: responsePlan.status,
      headers: responsePlan.headers,
    })
    // Stream start runs synchronously, but heartbeat persistence is async.
    // Make open's boundary observable to callers once that subscription owns
    // its wake, rather than returning a stream with an unarmed heartbeat.
    await this.heartbeatTail.catch(() => {})
    return response
  }

  /** Publish an already-persisted event without duplicating durable event storage. */
  async publish(event: ConversationEvent, seq: number): Promise<void> {
    const chunk = new TextEncoder().encode(formatSse(event, seq))
    for (const controller of this.subscribers) this.enqueue(controller, chunk)
    await this.reconcileHeartbeat().catch(async () => {
      this.dropAll()
      await this.reconcileHeartbeat().catch(() => {})
    })
  }

  async onJob(context: LifecycleJobContext): Promise<LifecycleJobOutcome | void> {
    const plan = backend.eventStreamJobPlan(context.job.fn)
    if (!plan.sendHeartbeat) return
    const chunk = new TextEncoder().encode(plan.chunk)
    for (const controller of this.subscribers) this.enqueue(controller, chunk)
    const reschedule = backend.eventStreamReschedulePlan(context.job.fn, this.subscribers.size, Date.now())
    if (reschedule.rescheduleAt === null) return
    return { rescheduleAt: reschedule.rescheduleAt }
  }

  async onJobError(context: LifecycleJobContext): Promise<LifecycleJobOutcome | void> {
    const plan = backend.eventStreamReschedulePlan(context.job.fn, this.subscribers.size, Date.now())
    if (plan.rescheduleAt === null) return
    return { rescheduleAt: plan.rescheduleAt }
  }

  private enqueue(controller: ReadableStreamDefaultController<Uint8Array>, chunk: Uint8Array): void {
    const preflight = backend.eventStreamEnqueuePlan(this.subscribers.has(controller), controller.desiredSize)
    if (preflight.action === "ignore") return
    if (preflight.action === "drop-close") {
      this.drop(controller, true)
      return
    }
    try {
      controller.enqueue(chunk)
      // Check after enqueue too: one oversized frame can exceed the byte
      // budget without a later event arriving to trigger another preflight.
      const postflight = backend.eventStreamPostEnqueuePlan(controller.desiredSize)
      if (postflight.action === "drop-close") this.drop(controller, true)
    } catch {
      this.drop(controller, false)
    }
  }

  private drop(controller: ReadableStreamDefaultController<Uint8Array>, close: boolean): void {
    const removed = this.subscribers.delete(controller)
    const plan = backend.eventStreamDropPlan(removed, close)
    if (!plan.removed) return
    if (plan.close) {
      try {
        controller.close()
      } catch {
        // Already closed by the stream implementation.
      }
    }
  }

  private dropAll(): void {
    for (const controller of this.subscribers) this.drop(controller, true)
  }

  private reconcileHeartbeat(): Promise<void> {
    const next = this.heartbeatTail.catch(() => {}).then(async () => {
      const jobs = this.lifecycle.jobs
      const subscribers = this.subscribers.size
      const scheduled = subscribers === 0 ? false : Boolean(jobs.get(this.constants.heartbeatJobID))
      const plan = backend.eventStreamHeartbeatPlan(subscribers, scheduled, Date.now())
      if (plan.action === "cancel") {
        await jobs.cancel(this.constants.heartbeatJobID)
        return
      }
      if (plan.action === "keep") return
      if (plan.job) await jobs.push(plan.job)
    })
    this.heartbeatTail = next
    return next
  }
}
