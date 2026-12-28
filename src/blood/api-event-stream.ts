import { callJson, callOut, jsonForBlood, wasm, writeText } from "./runtime.js"

export interface EventStreamConstantsJson {
  heartbeatJobID: string
  heartbeatFN: string
  heartbeatIntervalMs: number
  connectedChunk: string
  heartbeatChunk: string
}

export interface EventStreamOpenPlanJson {
  reset: boolean
  chunks: string[]
}

export interface EventStreamResponsePlanJson {
  status: number
  headers: {
    "content-type": string
    "cache-control": string
    connection: string
  }
}

export type EventStreamEnqueueActionJson = "ignore" | "drop-close" | "enqueue"
export type EventStreamPostEnqueueActionJson = "keep" | "drop-close"

export interface EventStreamEnqueuePlanJson {
  action: EventStreamEnqueueActionJson
}

export interface EventStreamPostEnqueuePlanJson {
  action: EventStreamPostEnqueueActionJson
}

export interface EventStreamDropPlanJson {
  removed: boolean
  close: boolean
}

export interface EventStreamHeartbeatJobJson {
  id: string
  fn: string
  time: number
  retry: { maxAttempts: number }
  singleflight: boolean
}

export type EventStreamHeartbeatPlanJson =
  | { action: "cancel"; job: null }
  | { action: "keep"; job: null }
  | { action: "push"; job: EventStreamHeartbeatJobJson }

export interface EventStreamJobPlanJson {
  sendHeartbeat: boolean
  chunk: string
}

export interface EventStreamReschedulePlanJson {
  rescheduleAt: number | null
}

export const eventStreamBackend = {
  eventStreamConstants(): EventStreamConstantsJson {
    return JSON.parse(callOut((out, outLength) => wasm.event_stream_constants(out, outLength))) as EventStreamConstantsJson
  },
  eventStreamLastEventId(header: string | null): number {
    const input = writeText(jsonForBlood({ header }))
    return wasm.event_stream_last_event_id(input.pointer, input.length)
  },
  eventStreamOpenPlan(input: unknown): EventStreamOpenPlanJson {
    return callJson(input, (p, l, o, ol) => wasm.event_stream_open_plan(p, l, o, ol))
  },
  eventStreamResponsePlan(): EventStreamResponsePlanJson {
    return JSON.parse(callOut((out, outLength) => wasm.event_stream_response_plan(out, outLength))) as EventStreamResponsePlanJson
  },
  eventStreamEnqueuePlan(subscribed: boolean, desiredSize: number | null): EventStreamEnqueuePlanJson {
    return callJson({ subscribed, desiredSize }, (p, l, o, ol) => wasm.event_stream_enqueue_plan(p, l, o, ol))
  },
  eventStreamPostEnqueuePlan(desiredSize: number | null): EventStreamPostEnqueuePlanJson {
    return callJson({ desiredSize }, (p, l, o, ol) => wasm.event_stream_post_enqueue_plan(p, l, o, ol))
  },
  eventStreamDropPlan(deleted: boolean, close: boolean): EventStreamDropPlanJson {
    return callJson({ deleted, close }, (p, l, o, ol) => wasm.event_stream_drop_plan(p, l, o, ol))
  },
  eventStreamHeartbeatPlan(subscribers: number, scheduled: boolean, now: number): EventStreamHeartbeatPlanJson {
    return callJson({ subscribers, scheduled, now }, (p, l, o, ol) => wasm.event_stream_heartbeat_plan(p, l, o, ol))
  },
  eventStreamJobPlan(fn: string): EventStreamJobPlanJson {
    return callJson({ fn }, (p, l, o, ol) => wasm.event_stream_job_plan(p, l, o, ol))
  },
  eventStreamReschedulePlan(fn: string, subscribers: number, now: number): EventStreamReschedulePlanJson {
    return callJson({ fn, subscribers, now }, (p, l, o, ol) => wasm.event_stream_reschedule_plan(p, l, o, ol))
  },
}
