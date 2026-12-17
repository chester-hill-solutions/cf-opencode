import {
  LifecycleCapability,
  type LifecycleJobContext,
  type LifecycleJobOutcome,
} from "agents/lifecycle"
import { EventReplay, type EventReplayStore } from "./event-replay"
import type { ConversationEvent } from "../events"
export type { EventReplayEntry, EventReplayStore } from "./event-replay"

const HEARTBEAT_JOB_ID = "sse:heartbeat"
const HEARTBEAT_FN = "heartbeat"
const HEARTBEAT_INTERVAL_MS = 15_000

/** Worker lifecycle adapter. Only the durable heartbeat job belongs here. */
export class ConversationEventStream extends LifecycleCapability {
  private readonly replay: EventReplay

  constructor(store: EventReplayStore) {
    super("event-stream")
    this.replay = new EventReplay(store, active => this.scheduleHeartbeat(active))
  }

  open(request: Request) { return this.replay.open(request) }
  publish(event: ConversationEvent, seq: number) { return this.replay.publish(event, seq) }

  async onStart(): Promise<void> {
    await this.lifecycle.jobs.cancel(HEARTBEAT_JOB_ID)
  }

  async onJob(context: LifecycleJobContext): Promise<LifecycleJobOutcome | void> {
    if (context.job.fn !== HEARTBEAT_FN || !this.replay.heartbeat()) return
    return { rescheduleAt: Date.now() + HEARTBEAT_INTERVAL_MS }
  }

  async onJobError(context: LifecycleJobContext): Promise<LifecycleJobOutcome | void> {
    if (context.job.fn !== HEARTBEAT_FN || !this.replay.active) return
    return { rescheduleAt: Date.now() + HEARTBEAT_INTERVAL_MS }
  }

  private async scheduleHeartbeat(active: boolean) {
    const jobs = this.lifecycle.jobs
    if (!active) {
      await jobs.cancel(HEARTBEAT_JOB_ID)
      return
    }
    if (jobs.get(HEARTBEAT_JOB_ID)) return
    await jobs.push({
      id: HEARTBEAT_JOB_ID,
      fn: HEARTBEAT_FN,
      time: Date.now() + HEARTBEAT_INTERVAL_MS,
      retry: { maxAttempts: 1 },
      singleflight: true,
    })
  }
}
