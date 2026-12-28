import { describe, expect, test } from "bun:test"
import { backend } from "../src/blood/backend"

describe("conversation jobs Blood decisions", () => {
  test("pump decisions read only their own state fields and retain session fencing", () => {
    const state = {
      phase: "running", sessionID: "s",
      get queue(): never { throw new Error("unexpected queue read") },
      get turnID(): never { throw new Error("unexpected turn read") },
    }
    expect(backend.turnExecutionPumpPhase({ state })).toEqual({ action: "observe", sessionID: "s" })
    const tool = {
      state: { phase: "running", sessionID: "s", turnID: "t",
        get queue(): never { throw new Error("unexpected queue read") } },
      sessionID: "s", settled: false, failurePresent: false, toolActivityPresent: true,
    }
    expect(backend.turnExecutionObserveToolGate(tool)).toBe(true)
    expect(backend.turnExecutionObserveToolGate({ ...tool, sessionID: "other" })).toBe(false)
    expect(backend.turnExecutionPumpPhase({ state: { toJSON: () => ({ phase: "settling", sessionID: "s" }) } }))
      .toEqual({ action: "observe", sessionID: "s" })
  })

  test("validates the kind before the time fence and rejects unsafe times", () => {
    expect(backend.conversationJobsScheduleValidate("turn:observe", 0)).toEqual({
      ok: true, id: "turn:observe", fn: "turnObserve",
    })
    expect(backend.conversationJobsScheduleValidate("turn:observe", -1)).toEqual({
      ok: false, error: "conversation job time must be an epoch millisecond",
    })
    expect(backend.conversationJobsScheduleValidate("turn:observe", 1.5)).toEqual({
      ok: false, error: "conversation job time must be an epoch millisecond",
    })
    expect(backend.conversationJobsScheduleValidate("turn:observe", Number.NaN)).toEqual({
      ok: false, error: "conversation job time must be an epoch millisecond",
    })
    expect(backend.conversationJobsScheduleValidate("turn:observe", Number.MAX_SAFE_INTEGER + 1)).toEqual({
      ok: false, error: "conversation job time must be an epoch millisecond",
    })
    expect(backend.conversationJobsScheduleValidate("removed:job" as never, -1)).toEqual({
      ok: false, error: "Unknown conversation job kind: removed:job",
    })
  })

  test("plans the durable push body, payload field order and coalesced time", () => {
    const base = {
      kind: "turn:observe",
      time: 9_000,
      payload: { sessionID: "s-1", epoch: 3, dueAt: 111, extra: true },
      prior: null,
      now: 1_000,
    }
    const planned = backend.conversationJobsSchedulePlan(base)
    expect(planned).toEqual({
      ok: true,
      job: {
        id: "turn:observe",
        fn: "turnObserve",
        time: 9_000,
        payload: { sessionID: "s-1", epoch: 3, dueAt: 9_000, extra: true },
        singleflight: true,
        recoveryLoop: true,
        retry: { maxAttempts: 1, baseDelayMs: 100, maxDelayMs: 1_000 },
      },
    })
    expect(JSON.stringify(planned)).toContain(
      '{"sessionID":"s-1","epoch":3,"dueAt":9000,"extra":true}',
    )
    const prior = {
      fn: "turnObserve",
      time: 5_000,
      payload: { sessionID: "s-1", epoch: 3, dueAt: 5_000 },
    }
    expect(backend.conversationJobsSchedulePlan({ ...base, prior })).toMatchObject({
      ok: true,
      job: { time: 5_000, payload: { dueAt: 5_000 } },
    })
    expect(backend.conversationJobsSchedulePlan({ ...base, prior, time: 3_000 })).toMatchObject({
      ok: true,
      job: { time: 3_000 },
    })
    expect(backend.conversationJobsSchedulePlan({
      ...base,
      prior: { ...prior, payload: { sessionID: "s-2", epoch: 3 } },
    })).toMatchObject({ ok: true, job: { time: 9_000 } })
  })

  test("dispatches only known job functions and normalizes payloads", () => {
    expect(backend.conversationJobsDispatchPlan("turnObserve", {
      sessionID: "s-1", epoch: 3, dueAt: 9, reason: "x", prompt: "drop",
    })).toEqual({
      matched: true,
      kind: "turn:observe",
      handler: "turnObserve",
      payload: { epoch: 3, sessionID: "s-1", dueAt: 9, reason: "x" },
    })
    expect(backend.conversationJobsDispatchPlan("removedLegacyHandler", { sessionID: "s-1" })).toEqual({
      matched: false,
    })
    expect(backend.conversationJobsDispatchPlan("turnObserve", null)).toEqual({
      matched: true,
      kind: "turn:observe",
      handler: "turnObserve",
      payload: {},
    })
  })
})
