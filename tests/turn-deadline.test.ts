import { describe, expect, it } from "bun:test"
import { previewTurnDeadline, resolveTurnDeadline, type TurnDeadlineContext } from "../src/turn-deadline"
import type { ConversationState } from "../src/state"

const minute = 60_000
const admin = { enabled: true, maxActiveMs: 60 * minute, maxWallMs: 90 * minute }
const defaults = { warnAfterMs: 20 * minute, steerAfterMs: 30 * minute, stopAfterMs: 40 * minute, wallAfterMs: 90 * minute }
const untrusted = "untrusted-value"

function invalid(run: () => unknown, field: string) {
  let rejected: unknown
  try { run() } catch (error) { rejected = error }
  expect(rejected).toBeInstanceOf(RangeError)
  const message = (rejected as RangeError).message
  expect(message.includes(untrusted)).toBe(false)
  expect(message).toContain(field)
  if (field.endsWith("Ms") || field === "now" || field === "runStartedAt") expect(message).toMatch(/\b(ms|milliseconds)\b/i)
}

describe("turn deadline authority", () => {
  it("requires explicit trusted enablement and both independent caps", () => {
    for (const disabled of [undefined, null, { enabled: false }]) {
      expect(resolveTurnDeadline(disabled, { warnAfterMs: null }, { stopAfterMs: 35 * minute })).toBeNull()
    }
    invalid(() => resolveTurnDeadline({ maxActiveMs: 1, maxWallMs: 2 }), "enabled")
    invalid(() => resolveTurnDeadline({ ...admin, enabled: "true" }), "enabled")
    invalid(() => resolveTurnDeadline({ enabled: true, maxWallMs: 1 }), "maxActiveMs")
    invalid(() => resolveTurnDeadline({ enabled: true, maxActiveMs: 60 * minute }), "maxWallMs")
    const resolved = resolveTurnDeadline(admin)
    expect(resolved).toStrictEqual(defaults)
    expect(Object.isFrozen(resolved)).toBe(true)
  })

  it("inherits each field independently and distinguishes omission from opt-out", () => {
    const configured = { ...admin, warnAfterMs: 8, steerAfterMs: 9, stopAfterMs: 10, wallAfterMs: 20 }
    const agent = { warnAfterMs: 4, steerAfterMs: null, stopAfterMs: 7 }
    expect(resolveTurnDeadline(configured, agent)).toStrictEqual({ ...agent, wallAfterMs: 20 })
    expect(resolveTurnDeadline(configured, agent, { warnAfterMs: null, steerAfterMs: 5 })).toStrictEqual({
      warnAfterMs: null, steerAfterMs: 5, stopAfterMs: 7, wallAfterMs: 20,
    })
    expect(resolveTurnDeadline(configured, agent, { warnAfterMs: null, stopAfterMs: 1, wallAfterMs: 1 }))
      .toStrictEqual({ warnAfterMs: null, steerAfterMs: null, stopAfterMs: 1, wallAfterMs: 1 })
  })

  it("rejects cap breaches and invalid inherited order instead of silently clamping", () => {
    invalid(() => resolveTurnDeadline({ ...admin, maxActiveMs: defaults.stopAfterMs - 1 }), "stopAfterMs")
    invalid(() => resolveTurnDeadline(admin, { stopAfterMs: admin.maxActiveMs + 1 }), "stopAfterMs")
    invalid(() => resolveTurnDeadline(admin, {}, { wallAfterMs: admin.maxWallMs + 1 }), "wallAfterMs")
    invalid(() => resolveTurnDeadline(admin, { wallAfterMs: admin.maxWallMs + 1 }, { wallAfterMs: 1 }), "wallAfterMs")
    invalid(() => resolveTurnDeadline({ ...admin, stopAfterMs: admin.maxActiveMs + 1 }, defaults), "stopAfterMs")
    invalid(() => resolveTurnDeadline(admin, { warnAfterMs: defaults.steerAfterMs }), "warnAfterMs")
    invalid(() => resolveTurnDeadline(admin, { steerAfterMs: 34 * minute }, { stopAfterMs: 34 * minute }), "steerAfterMs")
    invalid(() => resolveTurnDeadline(admin, { steerAfterMs: null }, { stopAfterMs: 10 * minute }), "warnAfterMs")
    expect(resolveTurnDeadline(admin, {}, { stopAfterMs: admin.maxActiveMs, wallAfterMs: admin.maxWallMs }))
      .toEqual({ ...defaults, stopAfterMs: admin.maxActiveMs })
  })

  it("requires positive finite safe integer milliseconds even on shadowed layers", () => {
    for (const field of ["maxActiveMs", "maxWallMs", "warnAfterMs", "steerAfterMs", "stopAfterMs", "wallAfterMs"]) {
      for (const value of [0, -1, 0.5, Infinity, NaN, Number.MAX_SAFE_INTEGER + 1, false, untrusted]) {
        invalid(() => resolveTurnDeadline({ ...admin, [field]: value }), field)
      }
    }
    for (const field of ["maxActiveMs", "maxWallMs", "stopAfterMs", "wallAfterMs"]) {
      invalid(() => resolveTurnDeadline({ ...admin, [field]: null }), field)
    }
    invalid(() => resolveTurnDeadline(admin, { steerAfterMs: untrusted }, { steerAfterMs: null }), "steerAfterMs")
    invalid(() => resolveTurnDeadline(admin, {}, { wallAfterMs: untrusted }), "wallAfterMs")
  })

  it("never accepts lower-layer authority, spending controls or unknown fields", () => {
    for (const override of [
      { enabled: true }, { enabled: false }, { maxActiveMs: 1 }, { maxWallMs: 1 },
      { spendLimitUSD: 0 }, { maxSpendUSD: 1 }, { extensionMs: 15 * minute },
      { grantedExtensionMs: 15 * minute }, { [untrusted]: untrusted },
    ]) {
      invalid(() => resolveTurnDeadline(admin, override), "unknown field")
      invalid(() => resolveTurnDeadline(admin, {}, override), "unknown field")
      invalid(() => resolveTurnDeadline({ enabled: false }, {}, override), "unknown field")
    }
    invalid(() => resolveTurnDeadline({ ...admin, [untrusted]: true }), "unknown field")
    invalid(() => resolveTurnDeadline({ ...admin, extensionMs: 15 * minute }), "unknown field")
    for (const value of [[], untrusted, true, 1]) {
      invalid(() => resolveTurnDeadline(value), "object")
      invalid(() => resolveTurnDeadline(admin, value), "object")
      invalid(() => resolveTurnDeadline(admin, {}, value), "object")
    }
  })
})

const start = 1_700_000_000_000
const running: ConversationState = {
  phase: "running", seen: [], pending: {}, runStartedAt: start, turnID: "turn",
  budgetReservation: { reservationID: "dispatch", dispatched: true },
}
const context: TurnDeadlineContext = {
  policy: resolveTurnDeadline(admin), runStartedAt: start, turnID: "turn", reservationID: "dispatch",
}

function preview(elapsedMs: number, patch: Partial<TurnDeadlineContext> = {}) {
  return previewTurnDeadline(running, start + elapsedMs, { ...context, ...patch })
}

describe("turn deadline clocks", () => {
  it("reports only the currently due threshold, including late wakes", () => {
    for (const [elapsed, due] of [
      [20 * minute - 1, null], [20 * minute, "warn"], [20 * minute + 1, "warn"],
      [30 * minute - 1, "warn"], [30 * minute, "steer"], [30 * minute + 1, "steer"],
      [40 * minute - 1, "steer"], [40 * minute, "stop"], [40 * minute + 1, "stop"],
      [61 * minute, "stop"],
    ] as const) {
      expect(preview(elapsed)).toStrictEqual({
        asOfMs: start + elapsed, enforced: false, activeElapsedMs: elapsed, wallElapsedMs: elapsed,
        remainingActiveMs: Math.max(0, 40 * minute - elapsed), remainingWallMs: 90 * minute - elapsed,
        remainingMs: Math.max(0, 40 * minute - elapsed), due, stopReason: due === "stop" ? "active" : null,
      })
    }
  })

  it("applies shortened deadlines and skips opted-out stages", () => {
    const policy = resolveTurnDeadline(admin, { warnAfterMs: null, steerAfterMs: 2 }, { stopAfterMs: 4 })
    expect([1, 2, 3, 4, 5].map(ms => preview(ms, { policy })?.due)).toEqual([null, "steer", "steer", "stop", "stop"])
    const silent = resolveTurnDeadline(admin, { warnAfterMs: null, steerAfterMs: null })
    expect(preview(39 * minute, { policy: silent })?.due).toBeNull()
    expect(preview(40 * minute, { policy: silent })?.due).toBe("stop")
  })

  it("excludes completed waits and exactly one current human wait, then resumes without double counting", () => {
    const completedWaitMs = 2 * minute + 3 * minute
    for (const kind of ["question", "approval"] as const) {
      const waiting = { kind, sinceMs: start + 25 * minute }
      expect(preview(35 * minute, { completedWaitMs, waiting })).toMatchObject({
        activeElapsedMs: 20 * minute, wallElapsedMs: 35 * minute, due: null, stopReason: null,
        remainingActiveMs: 20 * minute, remainingWallMs: 55 * minute, remainingMs: 20 * minute,
      })
    }
    const resumed = { completedWaitMs: completedWaitMs + 10 * minute, previousNowMs: start + 35 * minute }
    expect(preview(35 * minute, resumed)).toMatchObject({ activeElapsedMs: 20 * minute, due: "warn" })
    expect(preview(45 * minute, resumed)).toMatchObject({ activeElapsedMs: 30 * minute, due: "steer" })
    expect(preview(55 * minute, resumed)).toMatchObject({ activeElapsedMs: 40 * minute, due: "stop", stopReason: "active" })
  })

  it("keeps the shorter wall ceiling while waiting and gives it priority on a tie", () => {
    const policy = resolveTurnDeadline({ ...admin, maxWallMs: 10 * minute })
    const waiting = { kind: "approval", sinceMs: start + minute } as const
    for (const delta of [-1, 0, 1]) {
      expect(preview(10 * minute + delta, { policy, waiting })).toMatchObject({
        due: delta < 0 ? null : "stop", stopReason: delta < 0 ? null : "wall",
        activeElapsedMs: minute, remainingActiveMs: 39 * minute,
        remainingWallMs: Math.max(0, -delta), remainingMs: Math.max(0, -delta),
      })
    }
    const tied = resolveTurnDeadline(admin, {}, { wallAfterMs: 40 * minute })
    expect(preview(40 * minute, { policy: tied })).toMatchObject({ due: "stop", stopReason: "wall" })
    expect(preview(45 * minute, { waiting: { kind: "question", sinceMs: start + 40 * minute } }))
      .toMatchObject({ due: "stop", stopReason: "active" })
  })

  it("reports the effective remaining wall time even when steering becomes due on the active clock", () => {
    expect(preview(87 * minute, { completedWaitMs: 57 * minute })).toMatchObject({
      activeElapsedMs: 30 * minute, remainingActiveMs: 10 * minute,
      remainingWallMs: 3 * minute, remainingMs: 3 * minute, due: "steer", stopReason: null,
    })
  })

  it("reports the first expired limit on a late wake, including a wait opened after the active stop", () => {
    const late = 100 * minute
    const expired = { remainingActiveMs: 0, remainingWallMs: 0, remainingMs: 0, due: "stop" }
    expect(preview(late)).toMatchObject({ ...expired, stopReason: "active" })
    expect(preview(late, { waiting: { kind: "question", sinceMs: start + 45 * minute } }))
      .toMatchObject({ ...expired, stopReason: "active" })
    expect(preview(late, { completedWaitMs: 50 * minute })).toMatchObject({ ...expired, stopReason: "wall" })
    expect(preview(late, { completedWaitMs: 55 * minute })).toMatchObject({ ...expired, stopReason: "wall" })
  })

  it("rejects invalid dates, unsafe samples and clock reversal instead of granting time", () => {
    for (const time of [-1, 0.1, NaN, Infinity, 8_640_000_000_000_001, Number.MAX_SAFE_INTEGER + 1]) {
      invalid(() => previewTurnDeadline(running, time, context), "now")
      invalid(() => previewTurnDeadline({ ...running, runStartedAt: time }, start, { ...context, runStartedAt: time }), "runStartedAt")
    }
    invalid(() => preview(-1), "now")
    invalid(() => preview(10, { previousNowMs: start + 11 }), "previousNowMs")
    invalid(() => preview(10, { previousNowMs: start - 1 }), "previousNowMs")
    invalid(() => preview(10, { previousNowMs: NaN }), "previousNowMs")
  })

  it("never credits impossible or overlapping human waits", () => {
    for (const completedWaitMs of [-1, 0.5, 11, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
      invalid(() => preview(10, { completedWaitMs }), "completedWaitMs")
    }
    for (const sinceMs of [start - 1, start + 11, start + 0.5, NaN]) {
      invalid(() => preview(10, { waiting: { kind: "question", sinceMs } }), "waiting.sinceMs")
    }
    invalid(() => preview(10, { completedWaitMs: 6, waiting: { kind: "approval", sinceMs: start + 5 } }), "completedWaitMs")
  })

  it("rejects deadline arithmetic outside the representable date range", () => {
    const limit = 8_640_000_000_000_000
    const edge = limit - 10
    const dispatch = { ...running, runStartedAt: edge }
    const atEdge = (stopAfterMs: number, wallAfterMs: number) => previewTurnDeadline(dispatch, limit, {
      ...context, runStartedAt: edge,
      policy: resolveTurnDeadline(admin, { warnAfterMs: null, steerAfterMs: null, stopAfterMs, wallAfterMs }),
    })
    expect(atEdge(10, 10)).toMatchObject({ due: "stop", stopReason: "wall", remainingMs: 0 })
    invalid(() => atEdge(11, 10), "stopAfterMs")
    invalid(() => atEdge(10, 11), "wallAfterMs")
  })

  it("extends active thresholds only by completed waits and never past the wall ceiling", () => {
    const policy = resolveTurnDeadline(admin, {}, { wallAfterMs: 45 * minute })
    const paused = { policy, completedWaitMs: 15 * minute, previousNowMs: start + 30 * minute }
    const at = (elapsed: number) => preview(elapsed, paused)
    expect(at(44 * minute + 59_999)).toMatchObject({
      activeElapsedMs: 30 * minute - 1, wallElapsedMs: 45 * minute - 1, due: "warn", stopReason: null,
      remainingActiveMs: 10 * minute + 1, remainingWallMs: 1, remainingMs: 1,
    })
    expect(at(45 * minute)).toMatchObject({
      activeElapsedMs: 30 * minute, wallElapsedMs: 45 * minute, due: "stop", stopReason: "wall",
      remainingActiveMs: 10 * minute, remainingWallMs: 0, remainingMs: 0,
    })
    const warnOnly = resolveTurnDeadline(admin, { warnAfterMs: 20 * minute, steerAfterMs: null })
    const shifted = { policy: warnOnly, completedWaitMs: 10 * minute, previousNowMs: start + 25 * minute }
    expect(preview(29 * minute + 59_999, shifted)?.due).toBeNull()
    expect(preview(30 * minute, shifted)?.due).toBe("warn")
    expect(preview(49 * minute + 59_999, shifted)?.due).toBe("warn")
    expect(preview(50 * minute, shifted)).toMatchObject({ due: "stop", stopReason: "active", remainingActiveMs: 0 })
  })
})
