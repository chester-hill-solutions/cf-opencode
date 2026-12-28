import {
  LifecycleCapability,
  type LifecycleJobContext,
  type LifecycleJobOutcome,
} from "agents/lifecycle"
import { eventStreamBackend as backend } from "../blood/api-event-stream"
import { EventReplay, type EventReplayStore } from "./event-replay"
import type { ConversationEvent } from "../events"
export type { EventReplayEntry, EventReplayStore } from "./event-replay"

const { heartbeatJobID } = backend.eventStreamConstants()

/** Worker lifecycle adapter. Only the durable heartbeat job belongs here. */
export class ConversationEventStream extends LifecycleCapability {
  private readonly replay: EventReplay

  constructor(store: EventReplayStore) {
    super("event-stream")
    this.replay = new EventReplay(store, active => this.scheduleHeartbeat(active))
  }

  open(request: Request) { return this.replay.open(request) }
  publish(event: ConversationEvent, seq: number) { return this.replay.publish(event, seq) }

  override async onStart(): Promise<void> {
    await this.lifecycle.jobs.cancel(heartbeatJobID)
  }

  async onJob(context: LifecycleJobContext): Promise<LifecycleJobOutcome | void> {
    if (!backend.eventStreamJobPlan(context.job.fn).sendHeartbeat) return
    this.replay.heartbeat()
    return this.reschedule(context)
  }

  async onJobError(context: LifecycleJobContext): Promise<LifecycleJobOutcome | void> {
    return this.reschedule(context)
  }

  private reschedule(context: LifecycleJobContext) {
    const plan = backend.eventStreamReschedulePlan(context.job.fn, Number(this.replay.active), Date.now())
    return plan.rescheduleAt === null ? undefined : { rescheduleAt: plan.rescheduleAt }
  }

  private async scheduleHeartbeat(active: boolean) {
    const jobs = this.lifecycle.jobs
    const plan = backend.eventStreamHeartbeatPlan(Number(active), active && Boolean(jobs.get(heartbeatJobID)), Date.now())
    if (plan.action === "cancel") await jobs.cancel(heartbeatJobID)
    else if (plan.job) await jobs.push(plan.job)
  }
}
