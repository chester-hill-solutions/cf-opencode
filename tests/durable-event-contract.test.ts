import { describe, expect, test } from "bun:test"
import {
  DurableLogUnreplayable, DurableLogValidator, durableExecutionTerminal,
  expectedDurableVersion, SUPPORTED_DURABLE_VERSIONS, validateDurableEvent,
} from "../src/durable-event-contract"
import { Durable as DurableManifest } from "../runtime/opencode/node_modules/@opencode/schema/dist/durable-event-manifest.js"

const sessionID = "ses_contract"
const event = (seq: number, type = "session.step.started", overrides: Record<string, unknown> = {}) => ({
  id: "evt_" + seq,
  type,
  created: Date.UTC(2026, 11, 18),
  durable: { aggregateID: sessionID, seq, version: expectedDurableVersion(type) },
  data: { sessionID, assistantMessageID: "msg_1" },
  ...overrides,
})
const sync = (seq: number | undefined) => ({ type: "log.synced", aggregateID: sessionID, ...(seq === undefined ? {} : { seq }) })
const v2Types = [
  "session.deleted", "session.forked", "session.instructions.updated",
  "session.tool.success", "session.tool.failed",
]

describe("durable event contract", () => {
  test("supports durable versions 1 and 2 and maps every pinned v2 event type", () => {
    expect([...SUPPORTED_DURABLE_VERSIONS].sort()).toEqual([1, 2])
    for (const type of v2Types) {
      expect(expectedDurableVersion(type), type).toBe(2)
      expect(validateDurableEvent(event(1, type), sessionID).version, type).toBe(2)
    }
    expect(expectedDurableVersion("session.step.ended")).toBe(1)
    expect(expectedDurableVersion("session.tool.durable")).toBe(1)
    expect(validateDurableEvent(event(1, "session.tool.durable", {
      data: { sessionID, assistantMessageID: "msg_1", id: "call_1", data: { handle: "fixture" } },
    }), sessionID).version).toBe(1)
    expect(validateDurableEvent(event(1, "session.step.started", {
      data: { sessionID, assistantMessageID: "msg_1", credentialID: "cred_fixture" },
    }), sessionID).version).toBe(1)
    expect(validateDurableEvent(event(1, "session.tool.success"), sessionID).version).toBe(2)
  })

  test("the pinned @opencode/schema manifest defines exactly the supported v2 set", () => {
    const rows = [...DurableManifest.values()].map(definition => ({
      type: definition.type,
      version: definition.durable.version,
    }))
    expect(rows.length).toBeGreaterThan(40)
    expect(rows.filter(row => row.version === 2).map(row => row.type).sort()).toEqual([...v2Types].sort())
    for (const row of rows) {
      if (row.version !== 1 && row.version !== 2) throw new Error(`Unsupported pinned version for ${row.type}`)
      expect(expectedDurableVersion(row.type), row.type).toBe(row.version)
    }
  })

  test("rejects unsupported or future versions and version drift for an event type", () => {
    expect(() => validateDurableEvent(event(1, "session.step.ended", {
      durable: { aggregateID: sessionID, seq: 1, version: 3 },
    }), sessionID)).toThrow(DurableLogUnreplayable)
    expect(() => validateDurableEvent(event(1, "session.step.ended", {
      durable: { aggregateID: sessionID, seq: 1, version: 2 },
    }), sessionID)).toThrow(/unsupported durable version/)
    for (const type of v2Types) {
      expect(() => validateDurableEvent(event(1, type, {
        durable: { aggregateID: sessionID, seq: 1, version: 1 },
      }), sessionID), type).toThrow(/unsupported durable version/)
    }
  })

  test("rejects malformed identities, session mismatch and rows after log.synced", () => {
    expect(() => validateDurableEvent(event(1, "session.step.started", { id: "" }), sessionID)).toThrow(DurableLogUnreplayable)
    expect(() => validateDurableEvent(event(1, "session.step.started", { data: { sessionID: "foreign" } }), sessionID)).toThrow()
    expect(() => validateDurableEvent(event(1, "session.step.started", { durable: { aggregateID: "foreign", seq: 1, version: 1 } }), sessionID)).toThrow()
    const validator = new DurableLogValidator(sessionID)
    validator.push(event(1))
    expect(validator.push(sync(1))).toBeUndefined()
    expect(() => validator.push(event(2))).toThrow(/rows after log.synced/)
    expect(() => new DurableLogValidator(sessionID).push(sync(-1))).toThrow(/sync marker/)
    expect(() => new DurableLogValidator(sessionID).push({ ...sync(0), extra: true })).toThrow(/sync marker/)
    expect(() => new DurableLogValidator(sessionID).push({ ...sync(0), aggregateID: "foreign" })).toThrow(/sync marker/)
  })

  test("allows reserved forward gaps and markers while rejecting duplicate or out-of-order rows", () => {
    const gap = new DurableLogValidator(sessionID)
    gap.push(event(1))
    expect(gap.push(event(6))?.seq).toBe(6)
    expect(gap.push(sync(9))).toBeUndefined()
    expect(gap.finish()).toMatchObject({ watermark: 9, latestSeq: 6 })

    // Fork: only session.forked at sequence zero exists, excluded after=0; the
    // marker reports the copied sequence cursor.
    const fork = new DurableLogValidator(sessionID)
    expect(fork.push(sync(5))).toBeUndefined()
    expect(fork.finish()).toMatchObject({ watermark: 5, latestSeq: 0 })

    // Imported or migrated logs can start beyond sequence one and continue
    // strictly increasing after a stored cursor.
    const imported = new DurableLogValidator(sessionID)
    expect(imported.push(event(4))?.seq).toBe(4)
    imported.push(event(9))
    expect(imported.push(sync(9))).toBeUndefined()
    expect(imported.finish()).toMatchObject({ watermark: 9, latestSeq: 9 })
    const suffix = new DurableLogValidator(sessionID, { afterSeq: 4 })
    expect(suffix.push(event(9))?.seq).toBe(9)

    const duplicate = new DurableLogValidator(sessionID)
    duplicate.push(event(3))
    expect(() => duplicate.push(event(3, "session.step.started", { id: "evt_other" }))).toThrow(/out of order or duplicate/)
    expect(() => duplicate.push(event(2, "session.step.started", { id: "evt_other" }))).toThrow(/out of order or duplicate/)
    const ids = new DurableLogValidator(sessionID)
    ids.push(event(1))
    expect(() => ids.push(event(2, "session.step.started", { id: "evt_1" }))).toThrow(/duplicate event ID/)
    const behind = new DurableLogValidator(sessionID)
    behind.push(event(3))
    expect(() => behind.push(sync(2))).toThrow(/sync marker is invalid/)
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
    const beforeStart = new DurableLogValidator(sessionID)
    beforeStart.push(event(2, "session.execution.started"))
    expect(() => beforeStart.push(event(1, "session.execution.succeeded"))).toThrow(/out of order/)
    const afterStart = new DurableLogValidator(sessionID)
    afterStart.push(event(1, "session.execution.started"))
    expect(() => afterStart.push(event(1, "session.execution.succeeded", { id: "evt_other" }))).toThrow(/out of order/)

    // A suffix may omit the earlier start only when stored state carries it.
    const suffix = new DurableLogValidator(sessionID, { afterSeq: 2, startedSeq: 1 })
    suffix.push(event(3, "session.execution.succeeded"))
    suffix.push(sync(3))
    expect(suffix.finish()).toMatchObject({ startedSeq: 1, terminalSeq: 3 })
    const orphanSuffix = new DurableLogValidator(sessionID, { afterSeq: 2 })
    expect(() => orphanSuffix.push(event(3, "session.execution.succeeded"))).toThrow(/no preceding start/)
  })

  test("allows consecutive upstream execution terminals after a start", () => {
    const validator = new DurableLogValidator(sessionID)
    validator.push(event(1, "session.execution.started"))
    validator.push(event(2, "session.execution.succeeded"))
    validator.push(event(3, "session.execution.failed"))
    validator.push(sync(3))
    expect(validator.finish()).toMatchObject({ startedSeq: 1, terminalSeq: 3 })

    const restart = new DurableLogValidator(sessionID)
    restart.push(event(1, "session.execution.started"))
    restart.push({ ...event(2, "session.execution.interrupted"), data: { sessionID, reason: "shutdown" } })
    restart.push({ ...event(3, "session.execution.failed"), data: { sessionID, error: { message: "resume exhausted" } } })
    restart.push(sync(3))
    expect(restart.finish()).toMatchObject({ startedSeq: 1, terminalSeq: 3 })
  })

  test("rejects malformed stored fences and session ids", () => {
    expect(() => new DurableLogValidator("")).toThrow(DurableLogUnreplayable)
    for (const options of [
      { startedSeq: Number.NaN }, { startedSeq: -1 }, { startedSeq: "1" as unknown as number },
      { terminalSeq: Number.POSITIVE_INFINITY }, { terminalSeq: -1 }, { terminalSeq: "1" as unknown as number },
      { afterSeq: -1 }, { afterSeq: Number.NaN }, { requiredWatermark: -1 }, { requiredWatermark: Number.NaN },
    ]) {
      expect(() => new DurableLogValidator(sessionID, options)).toThrow(DurableLogUnreplayable)
    }
    expect(() => new DurableLogValidator(sessionID, { afterSeq: 2, startedSeq: Number.NaN })
      .push(event(3, "session.execution.succeeded"))).toThrow(/start fence is unreadable/)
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
