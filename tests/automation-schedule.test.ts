import { describe, expect, test } from "bun:test"
import { parseDailyScheduleRule, planDailySchedule, type DailyScheduleRule } from "../src/automation-schedule"

function rule(overrides: Partial<DailyScheduleRule> = {}): DailyScheduleRule {
  return {
    schemaVersion: 1, ruleID: "daily-check", revision: 1, effectiveAt: 0, enabled: true, task: "Check status",
    localTime: "09:00", timeZone: "America/Toronto", missedRunPolicy: "skip", ...overrides,
  }
}

function instant(value: string): number { return Date.parse(value) }

describe("daily schedule rules", () => {
  test("defaults the missed policy and validates the serializable contract", () => {
    const parsed = parseDailyScheduleRule({ ...rule(), missedRunPolicy: undefined })
    expect(parsed.missedRunPolicy).toBe("skip")
    expect(() => parseDailyScheduleRule({ ...rule(), revision: 0 })).toThrow()
    expect(() => parseDailyScheduleRule({ ...rule(), localTime: "9:00" })).toThrow()
    expect(() => parseDailyScheduleRule({ ...rule(), timeZone: "Mars/Olympus" })).toThrow()
    expect(() => parseDailyScheduleRule({ ...rule(), timeZone: "+05" })).toThrow()
    expect(() => parseDailyScheduleRule({ ...rule(), task: "   " })).toThrow()
    expect(() => parseDailyScheduleRule({ ...rule(), extra: true })).toThrow()
  })

  test("uses Toronto wall time in winter and summer", () => {
    const winter = planDailySchedule(rule(), { now: instant("2026-01-15T14:00:00Z") })
    expect(winter.due).toEqual({ localDate: "2026-01-15", dueAt: instant("2026-01-15T14:00:00Z"), disposition: "due" })
    const summer = planDailySchedule(rule(), { now: instant("2026-07-15T13:00:00Z") })
    expect(summer.due?.dueAt).toBe(instant("2026-07-15T13:00:00Z"))
  })

  test("skips a DST gap and emits one occurrence for a DST fold", () => {
    const gapRule = rule({ localTime: "02:30" })
    const gap = planDailySchedule(gapRule, { now: instant("2026-03-08T12:00:00Z") })
    expect(gap.due?.localDate).toBe("2026-03-07")
    expect(gap.next?.localDate).toBe("2026-03-09")
    const foldRule = rule({ localTime: "01:30" })
    const firstFoldInstant = instant("2026-11-01T05:30:00Z")
    const afterBothFolds = planDailySchedule(foldRule, { now: instant("2026-11-01T07:00:00Z") })
    expect(afterBothFolds.due).toEqual({ localDate: "2026-11-01", dueAt: firstFoldInstant, disposition: "missed" })
    expect(afterBothFolds.next?.localDate).toBe("2026-11-02")
  })

  test("includes the five minute edge and returns the latest missed occurrence only", () => {
    const atEdge = planDailySchedule(rule(), { now: instant("2026-01-15T14:05:00Z") })
    expect(atEdge.due?.disposition).toBe("due")
    const missed = planDailySchedule(rule({ missedRunPolicy: "catch-up-once" }), { now: instant("2026-01-20T20:00:00Z") })
    expect(missed.due).toEqual({ localDate: "2026-01-20", dueAt: instant("2026-01-20T14:00:00Z"), disposition: "catch-up" })
    expect(missed.next?.localDate).toBe("2026-01-21")
    expect(planDailySchedule(rule(), { now: instant("2026-01-20T20:00:00Z") }).due?.disposition).toBe("missed")
  })

  test("catches up on yesterday before today's run is due", () => {
    const now = instant("2026-01-20T13:00:00Z")
    const saved = rule({ missedRunPolicy: "catch-up-once" })
    expect(planDailySchedule(saved, { now, processedThrough: "2026-01-15" })).toEqual({
      due: { localDate: "2026-01-19", dueAt: instant("2026-01-19T14:00:00Z"), disposition: "catch-up" },
      next: { localDate: "2026-01-20", dueAt: instant("2026-01-20T14:00:00Z") },
    })
    expect(() => planDailySchedule(saved, { now, processedThrough: "2026-02-31" })).toThrow()
  })

  test("respects the processed cursor, activation time, edits and disabled rules", () => {
    const now = instant("2026-01-15T15:00:00Z")
    expect(planDailySchedule(rule(), { now, processedThrough: "2026-01-15" }).due).toBeNull()
    expect(planDailySchedule(rule({ effectiveAt: instant("2026-01-15T14:30:00Z") }), { now }).due).toBeNull()
    expect(planDailySchedule(rule({ enabled: false }), { now })).toEqual({ next: null, due: null })
    expect(planDailySchedule(rule(), { now, processedThrough: "9999-12-31" })).toEqual({ next: null, due: null })
    expect(planDailySchedule(rule({ revision: 2, localTime: "16:00" }), { now, processedThrough: "2026-01-15" }).due).toBeNull()
    expect(planDailySchedule(rule({ revision: 2, localTime: "16:00" }), { now, processedThrough: "2026-01-15" }).next?.dueAt).toBe(instant("2026-01-16T21:00:00Z"))
  })

  test("supports fractional-hour offsets", () => {
    const plan = planDailySchedule(rule({ timeZone: "Asia/Kathmandu", localTime: "09:00" }), { now: instant("2026-01-15T03:30:00Z") })
    expect(plan.due?.dueAt).toBe(instant("2026-01-15T03:15:00Z"))
  })

  test("resolves a half-hour DST transition and a skipped civil date", () => {
    const lordHowe = planDailySchedule(rule({ timeZone: "Australia/Lord_Howe", localTime: "02:15" }), { now: instant("2026-10-04T12:00:00Z") })
    expect(lordHowe.due?.localDate).toBe("2026-10-03")
    expect(lordHowe.next?.localDate).toBe("2026-10-05")
    const apia = planDailySchedule(rule({ timeZone: "Pacific/Apia", localTime: "09:00" }), { now: instant("2011-12-30T08:00:00Z") })
    expect(apia.due?.localDate).toBe("2011-12-29")
    expect(apia.next?.localDate).toBe("2011-12-31")
  })
})
