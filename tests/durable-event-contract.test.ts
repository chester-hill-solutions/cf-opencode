import { describe, expect, test } from "bun:test"
import {
  DurableLogUnreplayable, DurableLogValidator, durableExecutionTerminal,
  expectedDurableVersion, SUPPORTED_DURABLE_VERSIONS, validateDurableEvent,
} from "../src/durable-event-contract"

const sessionID = "ses_contract"
const event = (seq: number, type = "session.step.started", overrides: Record<string, unknown> = {}) => ({
  id: "evt_" + seq,
  type,
  created: Date.UTC(2026, 11, 18),
  durable: { aggregateID: sessionID, seq, version: expectedDurableVersion(type) },
  data: { sessionID, assistantMessageID: "msg_1" },
  ...overrides,
})
const sync = (seq: number) => ({ type: "log.synced", aggregateID: sessionID, seq })

describe("durable event contract", () => {
  test("supports durable versions 1 and 2 and maps known v2 event types", () => {
    expect([...SUPPORTED_DURABLE_VERSIONS].sort()).toEqual([1, 2])
    expect(expectedDurableVersion("session.instructions.updated")).toBe(2)
    expect(expectedDurableVersion("session.tool.success")).toBe(2)
    expect(expectedDurableVersion("session.tool.failed")).toBe(2)
    expect(expectedDurableVersion("session.step.ended")).toBe(1)
    expect(validateDurableEvent(event(1, "session.tool.success"), sessionID).version).toBe(2)
  })

  test("rejects unsupported or future versions and version drift for an event type", () => {
    expect(() => validateDurableEvent(event(1, "session.step.ended", {
      durable: { aggregateID: sessionID, seq: 1, version: 3 },
    }), sessionID)).toThrow(DurableLogUnreplayable)
    expect(() => validateDurableEvent(event(1, "session.step.ended", {
      durable: { aggregateID: sessionID, seq: 1, version: 2 },
    }), sessionID)).toThrow(/unsupported durable version/)
    expect(() => validateDurableEvent(event(1, "session.instructions.updated", {
      durable: { aggregateID: sessionID, seq: 1, version: 1 },
    }), sessionID)).toThrow(/unsupported durable version/)
  })

  test("rejects malformed identities, session mismatch and rows after log.synced", () => {
    expect(() => validateDurableEvent(event(1, "session.step.started", { id: "" }), sessionID)).toThrow(DurableLogUnreplayable)
    expect(() => validateDurableEvent(event(1, "session.step.started", { data: { sessionID: "foreign" } }), sessionID)).toThrow()
    expect(() => validateDurableEvent(event(1, "session.step.started", { durable: { aggregateID: "foreign", seq: 1, version: 1 } }), sessionID)).toThrow()
    const validator = new DurableLogValidator(sessionID)
    validator.push(event(1))
    expect(validator.push(sync(1))).toBeUndefined()
    expect(() => validator.push(event(2))).toThrow(/rows after log.synced/)
    expect(() => new DurableLogValidator(sessionID).push(sync(1))).toThrow(/sync marker/)
    expect(() => new DurableLogValidator(sessionID).push({ ...sync(0), extra: true })).toThrow(/sync marker/)
    expect(() => new DurableLogValidator(sessionID).push({ ...sync(0), aggregateID: "foreign" })).toThrow(/sync marker/)
  })

  test("requires contiguous unique sequences and an exact final sync watermark", () => {
    const gap = new DurableLogValidator(sessionID)
    gap.push(event(1))
    expect(() => gap.push(event(3))).toThrow(/cursor gap/)
    const duplicate = new DurableLogValidator(sessionID)
    duplicate.push(event(1))
    expect(() => duplicate.push(event(1, "session.step.started", { id: "evt_other" }))).toThrow(/out of order/)
    const ids = new DurableLogValidator(sessionID)
    ids.push(event(1))
    expect(() => ids.push(event(2, "session.step.started", { id: "evt_1" }))).toThrow(/duplicate event ID/)
    const marker = new DurableLogValidator(sessionID)
    marker.push(event(1))
    expect(() => marker.push(sync(2))).toThrow(/sync marker is invalid/)
    const missing = new DurableLogValidator(sessionID)
    missing.push(event(1))
    expect(() => missing.finish()).toThrow(/ended without log.synced/)
  })

  test("enforces an explicit started-before-terminal order including suffix replays", () => {
    const started = event(1, "session.execution.started")
    const terminal = event(2, "session.execution.succeeded")
    const valid = new DurableLogValidator(sessionID)
    valid.push(started)
    expect(valid.push(terminal)?.type).toBe("session.execution.succeeded")
    expect(valid.push(sync(2))).toBeUndefined()
    expect(valid.finish()).toMatchObject({ watermark: 2, startedSeq: 1, terminalSeq: 2 })

    const terminalOnly = new DurableLogValidator(sessionID)
    expect(() => terminalOnly.push(event(1, "session.execution.succeeded"))).toThrow(/terminal has no preceding start/)
    const terminalFirst = new DurableLogValidator(sessionID)
    terminalFirst.push(event(1, "session.execution.started"))
    terminalFirst.push(terminal)
    expect(() => terminalFirst.push(event(3, "session.execution.failed"))).toThrow(/terminal is out of order/)

    // A suffix may omit the earlier start only when stored state carries it.
    const suffix = new DurableLogValidator(sessionID, { afterSeq: 2, startedSeq: 1 })
    suffix.push(event(3, "session.execution.succeeded"))
    suffix.push(sync(3))
    expect(suffix.finish()).toMatchObject({ startedSeq: 1, terminalSeq: 3 })
    const orphanSuffix = new DurableLogValidator(sessionID, { afterSeq: 2 })
    expect(() => orphanSuffix.push(event(3, "session.execution.succeeded"))).toThrow(/no preceding start/)
  })

  test("keeps non-user interruption as a terminal fence without user-stop outcome", () => {
    expect(durableExecutionTerminal("session.execution.interrupted", "user")).toEqual({ terminalOutcome: "interrupted" })
    expect(durableExecutionTerminal("session.execution.interrupted", "shutdown")).toEqual({ terminalOutcome: undefined })
    expect(durableExecutionTerminal("session.execution.succeeded", undefined)).toEqual({ terminalOutcome: "succeeded" })
    expect(durableExecutionTerminal("session.step.ended", undefined)).toBeUndefined()
    const validator = new DurableLogValidator(sessionID)
    validator.push(event(1, "session.execution.started"))
    validator.push({ ...event(2, "session.execution.interrupted"), data: { sessionID, reason: "shutdown" } })
    validator.push(sync(2))
    expect(validator.finish()).toMatchObject({ startedSeq: 1, terminalSeq: 2 })
  })
})
