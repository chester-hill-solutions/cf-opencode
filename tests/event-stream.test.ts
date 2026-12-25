import { describe, expect, test } from "bun:test"
import { backend } from "../src/blood/backend"

describe("event stream Blood decisions", () => {
  test("publishes constants and response headers from Blood", () => {
    expect(backend.eventStreamConstants()).toEqual({
      heartbeatJobID: "sse:heartbeat",
      heartbeatFN: "heartbeat",
      heartbeatIntervalMs: 15_000,
      connectedChunk: ": connected\n\n",
      heartbeatChunk: ": heartbeat\n\n",
    })
    expect(backend.eventStreamResponsePlan()).toEqual({
      status: 200,
      headers: {
        "content-type": "text/event-stream",
        "cache-control": "no-cache",
        connection: "keep-alive",
      },
    })
  })

  test("normalizes Last-Event-ID without losing Infinity", () => {
    expect(backend.eventStreamLastEventId(null)).toBe(0)
    expect(backend.eventStreamLastEventId("")).toBe(0)
    expect(backend.eventStreamLastEventId("0")).toBe(0)
    expect(backend.eventStreamLastEventId("2")).toBe(2)
    expect(backend.eventStreamLastEventId(" 0x10 ")).toBe(16)
    expect(backend.eventStreamLastEventId("abc")).toBe(0)
    expect(backend.eventStreamLastEventId("-0")).toBe(0)
    expect(backend.eventStreamLastEventId("Infinity")).toBe(Infinity)
    expect(backend.eventStreamLastEventId("-Infinity")).toBe(-Infinity)
  })

  test("plans reset, replay and connected frames in order", () => {
    const plan = backend.eventStreamOpenPlan({
      lastID: 2,
      oldestPresent: true,
      oldest: 5,
      replay: [
        { seq: 4, event: { type: "assistant", text: "four" } },
        { seq: 5, event: { type: "settled" } },
      ],
    })
    expect(plan.reset).toBe(true)
    expect(plan.chunks).toEqual([
      'event: reset\ndata: {"type":"reset"}\n\n',
      'id: 4\nevent: assistant\ndata: {"type":"assistant","text":"four"}\n\n',
      'id: 5\nevent: settled\ndata: {"type":"settled"}\n\n',
      ": connected\n\n",
    ])
    const noReset = backend.eventStreamOpenPlan({
      lastID: 4,
      oldestPresent: true,
      oldest: 5,
      replay: [],
    })
    expect(noReset).toEqual({ reset: false, chunks: [": connected\n\n"] })
  })

  test("decides subscriber enqueue, post-enqueue, drop and slow boundaries", () => {
    expect(backend.eventStreamEnqueuePlan(false, -70_000)).toEqual({ action: "ignore" })
    expect(backend.eventStreamEnqueuePlan(true, -65_536)).toEqual({ action: "enqueue" })
    expect(backend.eventStreamEnqueuePlan(true, -65_537)).toEqual({ action: "drop-close" })
    expect(backend.eventStreamEnqueuePlan(true, null)).toEqual({ action: "enqueue" })
    expect(backend.eventStreamPostEnqueuePlan(-65_536)).toEqual({ action: "keep" })
    expect(backend.eventStreamPostEnqueuePlan(-65_537)).toEqual({ action: "drop-close" })
    expect(backend.eventStreamDropPlan(true, true)).toEqual({ removed: true, close: true })
    expect(backend.eventStreamDropPlan(true, false)).toEqual({ removed: true, close: false })
    expect(backend.eventStreamDropPlan(false, true)).toEqual({ removed: false, close: false })
  })

  test("plans heartbeat cancellation, push, keep and rescheduling", () => {
    expect(backend.eventStreamHeartbeatPlan(0, true, 1000)).toEqual({ action: "cancel", job: null })
    expect(backend.eventStreamHeartbeatPlan(1, true, 1000)).toEqual({ action: "keep", job: null })
    expect(backend.eventStreamHeartbeatPlan(1, false, 1000)).toEqual({
      action: "push",
      job: {
        id: "sse:heartbeat",
        fn: "heartbeat",
        time: 16_000,
        retry: { maxAttempts: 1 },
        singleflight: true,
      },
    })
    expect(backend.eventStreamJobPlan("other")).toEqual({ sendHeartbeat: false, chunk: "" })
    expect(backend.eventStreamJobPlan("heartbeat")).toEqual({
      sendHeartbeat: true,
      chunk: ": heartbeat\n\n",
    })
    expect(backend.eventStreamReschedulePlan("heartbeat", 1, 1000)).toEqual({ rescheduleAt: 16_000 })
    expect(backend.eventStreamReschedulePlan("heartbeat", 0, 1000)).toEqual({ rescheduleAt: null })
    expect(backend.eventStreamReschedulePlan("other", 1, 1000)).toEqual({ rescheduleAt: null })
  })
})
