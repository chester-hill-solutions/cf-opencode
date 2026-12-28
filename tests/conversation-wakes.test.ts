import { expect, test } from "bun:test"
import {
  admissionDeadline, afterDrain, busy, checkpointDeadline, dispatchedReservation, originalRetry,
  checkWarm, ownsAdmission, repairPort, runtimeBusy, runtimeRunning, scheduleOriginal, shouldResume, wake, Wake, warmGeneration,
} from "../src/blood/conversation-wakes.js"
import type { ConversationState } from "../src/conversation-state.js"

const state = (fields: Partial<ConversationState>): ConversationState => ({ seen: [], pending: {}, ...fields })
const head = { id: "q", attempts: 0, source: "http", enqueuedAt: 1, text: "private", nextAttemptAt: 100 } as const
function unexpected(): never { throw new Error("unexpected read") }

test("a missing ID skips the queue; draining checks the replacement before reading its deadline", () => {
  const queued = state({ queue: [head] })
  expect(admissionDeadline({ ...queued, get queue() { return unexpected() } }, {})).toBeUndefined()
  expect(admissionDeadline(queued, { queueID: "q" })).toBe(100)
  const other = { ...head, id: "other", get nextAttemptAt() { return unexpected() } }
  expect(afterDrain(state({ queue: [other] }), { queueID: "q" }, 2000)).toBeUndefined()
})

test("checkpoint fallback is nullish, persistence is truthy and phase can bypass every activity getter", () => {
  let reads = 0
  const pending = { ...state({ checkpointPending: true }), get checkpointRetryAt() { return reads++ ? 1 : 0 } }
  expect(checkpointDeadline(pending)).toEqual({ due: 0, patch: false })
  expect(checkpointDeadline(state({ checkpointPending: true, checkpointRetryAt: 0 }))).toEqual({ due: 0, patch: true })
  expect(busy(wake(Wake.Phase, false), unexpected, unexpected, unexpected)).toBe(true)
})

test("retry and recovery read activity in different orders and stop at the first busy owner", () => {
  const calls: string[] = []
  const admission = () => { calls.push("admission"); return false }
  const pump = () => { calls.push("pump"); return true }
  const recovery = () => { calls.push("recovery"); return false }
  expect(busy(Wake.RetryAdmission, admission, pump, unexpected)).toBe(true)
  expect(busy(Wake.WakeRecovery, admission, pump, recovery)).toBe(true)
  expect(calls).toEqual(["admission", "pump", "recovery", "admission", "pump"])
})

test("stale recovery checks ownership again but keeps the first queue identity", () => {
  const before = state({ phase: "admitting", admissionID: "a", queue: [head] })
  const retry = originalRetry(before)
  const current = { ...before, queue: [{ ...head, id: "new" }] }
  expect(ownsAdmission(current, { admissionID: "a" })).toBe(true)
  expect(ownsAdmission(current, { admissionID: "b" })).toBe(false)
  expect(ownsAdmission({ ...current, get admissionID() { return unexpected() } }, {})).toBe(true)
  expect(scheduleOriginal(current, retry)).toBe(true)
  expect(retry.queueID).toBe("q")
  expect(scheduleOriginal(state({}), retry)).toBe(false)
})

test("dispatched recovery fences date behind ID and resumes only outside observation phases", () => {
  const reservation = { dispatched: true, reservationID: "r", get date() { return unexpected() } }
  const current = state({ budgetReservation: reservation })
  expect(dispatchedReservation(current, {})).toBeUndefined()
  expect(() => dispatchedReservation(current, { reservationID: "r" })).toThrow("unexpected read")
  expect(shouldResume(current)).toBe(true)
  expect(shouldResume(state({ phase: "running" }))).toBe(false)
  expect(shouldResume(state({ phase: "settling" }))).toBe(false)
})

test("a head disappearing between post-drain reads propagates the original getter error", () => {
  const error = new Error("queue changed")
  let reads = 0
  const after = { ...state({}), get queue() {
    if (++reads === 3) throw error
    return [head]
  } }
  expect(() => afterDrain(after, { queueID: "q" }, 2000)).toThrow(error)
  expect(reads).toBe(3)
})

test("runtime busy matches each original observation order through every possible first blocker", async () => {
  for (const [probe, order] of [
    [Wake.IdleBusy, ["admission", "pump", "recovery", "onboarding", "idleJobs", "upgrade", "repair"]],
    [Wake.CheckBusy, ["admission", "pump", "recovery", "upgrade"]],
    [Wake.RepairBusy, ["admission", "pump", "recovery", "jobs", "upgrade"]],
    [Wake.RepositoryBusy, ["admission", "pump", "recovery", "ready", "generation", "running", "upgrade"]],
  ] as const) {
    for (let i = 0; i <= order.length; i++) {
      const calls: string[] = []
      const read = (name: string) => () => {
        calls.push(name)
        return name === order[i]
      }
      const result = await runtimeBusy(probe, {
        activity: () => busy(Wake.RetryAdmission, read("admission"), read("pump"), read("recovery")),
        onboarding: read("onboarding"), idleJobs: read("idleJobs"), jobs: read("jobs"),
        ready: read("ready"), generation: read("generation"), running: read("running"),
        upgrade: async () => read("upgrade")(), repair: async () => read("repair")(),
      })
      expect(result).toBe(i < order.length)
      expect(calls).toEqual(order.slice(0, i + 1))
    }
  }
})

test("warm checks match the original result and getter trace for every combination", () => {
  for (let mask = 0; mask < 128; mask++) {
    const trace: number[] = []
    const read = (bit: number) => {
      trace.push(bit)
      return Boolean(mask & (1 << bit))
    }
    const runtime = {
      get ready() { return read(0) },
      get apiPort() { return read(1) ? {} : undefined },
      get generation() { return read(2) ? "g" : "" },
    }
    const expected = Boolean(runtime.ready && runtime.apiPort && runtime.generation && read(3) &&
      (read(4) || read(5) || read(6)))
    const original = trace.splice(0)
    const running = () => runtimeRunning(() => read(4), () => read(5), () => read(6))
    expect(checkWarm(() => runtime, () => read(3), running)).toBe(expected)
    expect(trace).toEqual(original)
  }
})

test("preflight needs only a generation; repair reads the port last and preserves its identity", () => {
  const port = {}
  const runtime = { ready: true, generation: "g", get apiPort() { return unexpected() } }
  expect(warmGeneration(() => runtime)).toBe(true)
  expect(repairPort(() => runtime, () => false)).toBeUndefined()
  expect(repairPort(() => ({ ready: true, generation: "" }), unexpected)).toBeUndefined()
  expect(repairPort(() => ({ ready: true, generation: "g", apiPort: port }), () => true)).toBe(port)
  expect(runtimeRunning(() => false, () => false, () => undefined)).toBe(false)
})
