import { describe, expect, test } from "bun:test"
import { occurrenceCursor, parseDailyScheduleRule, planDailySchedule, type DailyScheduleRule } from "../src/automation-schedule"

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

describe("selected local weekdays", () => {
  function weekly(weekdays: number[], overrides: Partial<DailyScheduleRule> = {}) {
    const [hour, minute] = (overrides.localTime ?? "09:00").split(":")
    return rule({ schemaVersion: 2, cron: [minute, hour, "*", "*", weekdays.join(",")].join(" "), ...overrides })
  }

  test("validates cron weekdays only on v2 rules", () => {
    expect(parseDailyScheduleRule(weekly([7, 1, 5])).cron).toBe("00 09 * * 7,1,5")
    expect(parseDailyScheduleRule(rule())).toEqual(rule())
    expect(() => parseDailyScheduleRule(rule({ cron: "0 9 * * 1" }))).toThrow()
    expect(() => parseDailyScheduleRule(rule({ schemaVersion: 2 }))).toThrow()
    for (const weekdays of [[], [-1], [8], [3.5]]) {
      expect(() => parseDailyScheduleRule(weekly(weekdays))).toThrow()
    }
  })

  test("uses local calendar days across the year boundary", () => {
    const now = instant("2026-12-31T10:00:00Z")
    const plan = planDailySchedule(weekly([5], { timeZone: "Pacific/Kiritimati", localTime: "00:00" }), { now })
    expect(plan.due).toEqual({ localDate: "2027-01-01", dueAt: now, disposition: "due" })
    expect(plan.next?.localDate).toBe("2027-01-08")
  })

  test("catches up only the most recent eligible weekday and respects the cursor across edits", () => {
    const now = instant("2026-01-19T13:30:00Z")
    const schedule = weekly([1, 2, 3, 4, 5])
    expect(planDailySchedule(schedule, { now }).due?.disposition).toBe("missed")
    const catchUp = planDailySchedule({ ...schedule, missedRunPolicy: "catch-up-once" }, { now })
    expect(catchUp.due).toEqual({ localDate: "2026-01-16", dueAt: instant("2026-01-16T14:00:00Z"), disposition: "catch-up" })
    expect(catchUp.next?.localDate).toBe("2026-01-19")
    expect(planDailySchedule(weekly([1, 5]), { now, processedThrough: "2026-01-16" }).due).toBeNull()
    expect(planDailySchedule(weekly([5], { effectiveAt: now }), { now }).next?.localDate).toBe("2026-01-23")
  })

  test("skips a missing Sunday clock time and admits the first repeated hour only", () => {
    const gap = planDailySchedule(weekly([7], { localTime: "02:30" }), { now: instant("2026-03-08T12:00:00Z") })
    expect(gap.due?.localDate).toBe("2026-03-01")
    expect(gap.next?.localDate).toBe("2026-03-15")
    const fold = weekly([7], { localTime: "01:30" })
    const now = instant("2026-11-01T06:30:00Z")
    expect(planDailySchedule(fold, { now }).due?.dueAt).toBe(instant("2026-11-01T05:30:00Z"))
    expect(planDailySchedule(fold, { now, processedThrough: "2026-11-01" })).toEqual({
      due: null, next: { localDate: "2026-11-08", dueAt: instant("2026-11-08T06:30:00Z") },
    })
  })
})

describe("five-field cron planner", () => {
  const cron = (expression: string) => rule({ schemaVersion: 2, cron: expression })

  test("rejects malformed fields, macros, seconds and non-calendar syntax", () => {
    for (const expression of [
      "", "@daily", "* * * *", "* * * * * *", "0 24 * * *", "60 0 * * *", "0 */0 * * *", "0 9 0 * *",
      "0 9 * 13 *", "0 9 * * 8", "0 9 * JAN MON-FR", "0 9 * * FRI-MON", "0 9 * * 1,,3", "0 9 * * 1#2",
    ]) expect(() => parseDailyScheduleRule(cron(expression))).toThrow()
  })

  test("handles ranges, lists, steps, preferred weekdays and traditional OR semantics", () => {
    const now = instant("2026-01-15T14:00:01Z")
    const combined = cron("0,15-45/15 9-17 * JAN,MAR MON-FRI")
    expect(planDailySchedule(combined, { now }).next?.dueAt).toBe(instant("2026-01-15T14:15:00Z"))
    const either = cron("0 9 16 JAN MON")
    expect(planDailySchedule(either, { now }).next?.localDate).toBe("2026-01-16")
    expect(planDailySchedule(either, { now: instant("2026-01-16T15:00:00Z") }).next?.localDate).toBe("2026-01-19")
    expect(planDailySchedule(cron("0 9 * * 0"), { now })).toEqual(planDailySchedule(cron("0 9 * * 7"), { now }))
  })

  test("bounds impossible dates and crosses non-leap centuries", () => {
    const now = instant("2096-03-01T00:00:00Z")
    expect(planDailySchedule(cron("0 9 29 FEB *"), { now }).next?.localDate).toBe("2104-02-29")
    expect(planDailySchedule(cron("0 9 31 FEB *"), { now })).toEqual({ next: null, due: null })
  })

  test("skips gaps and every repeated minute while admitting the next distinct minute", () => {
    const schedule = cron("* * * * *")
    const spring = planDailySchedule(schedule, { now: instant("2026-03-08T06:59:00Z") })
    expect(spring.next?.dueAt).toBe(instant("2026-03-08T07:00:00Z"))
    const now = instant("2026-11-01T06:15:00Z")
    const fall = planDailySchedule(schedule, { now })
    expect(fall.due?.dueAt).toBe(instant("2026-11-01T05:59:00Z"))
    expect(fall.next?.dueAt).toBe(instant("2026-11-01T07:00:00Z"))
    const after = planDailySchedule(schedule, { now, processedThrough: "2026-11-01T01:59" })
    expect(after.due).toBeNull()
    expect(after.next).toEqual(fall.next)
    expect(() => planDailySchedule(schedule, { now, processedThrough: "2026-11-01T24:01" })).toThrow()
  })

  test("accepts a previous daily cursor and preserves skip, catch-up and schedule-only pause", () => {
    const now = instant("2026-01-15T14:47:00Z")
    const schedule = cron("*/15 * * * *")
    expect(planDailySchedule(schedule, { now, processedThrough: "2026-01-15" }).next?.localDate).toBe("2026-01-16")
    expect(planDailySchedule({ ...schedule, scheduleEnabled: false }, { now })).toEqual({ next: null, due: null })
    const later = now + 5 * 60_000
    expect(planDailySchedule(schedule, { now: later }).due?.disposition).toBe("missed")
    const catchUp = planDailySchedule({ ...schedule, missedRunPolicy: "catch-up-once" }, { now: later })
    expect(catchUp.due).toMatchObject({ dueAt: instant("2026-01-15T14:45:00Z"), disposition: "catch-up" })
    expect(planDailySchedule(schedule, { now: later, processedThrough: "2026-01-15T09:45" }).due).toBeNull()
  })
})

test("validates timezone, cron, evaluation and cursor in order before pausing", () => {
  const paused = rule({ schemaVersion: 2, scheduleEnabled: false })
  const invalid = { now: -1, processedThrough: "2026-02-29" }
  expect(() => planDailySchedule({ ...paused, cron: "!", timeZone: "Mars/Test" }, invalid))
    .toThrow("Invalid daily schedule time zone")
  expect(() => planDailySchedule({ ...paused, cron: "!" }, invalid)).toThrow("Invalid five-field cron expression")
  expect(() => planDailySchedule(paused, invalid)).toThrow("Invalid schedule evaluation time")
  expect(() => planDailySchedule(paused, { ...invalid, now: 0 })).toThrow("Invalid processed schedule date")
})

test("an edit between folds cannot activate the second copy of a consumed minute", () => {
  const schedule = rule({ localTime: "01:30", effectiveAt: instant("2026-11-01T06:00Z") })
  const plan = planDailySchedule(schedule, { now: instant("2026-11-01T06:45Z") })
  expect(plan).toEqual({ next: { localDate: "2026-11-02", dueAt: instant("2026-11-02T06:30Z") }, due: null })
})

test("the final UTC minute runs once and its cron cursor exhausts the calendar", () => {
  const schedule = rule({ schemaVersion: 2, cron: "* * * * *", timeZone: "UTC" })
  const now = instant("9999-12-31T23:59:59.999Z")
  const plan = planDailySchedule(schedule, { now })
  expect(plan).toEqual({ next: null, due: { localDate: "9999-12-31", dueAt: now - 59999, disposition: "due" } })
  expect(planDailySchedule(schedule, { now, processedThrough: "9999-12-31T23:59" })).toEqual({ next: null, due: null })
})

test("daily rule retains UTF-16 strings, explicit undefined, negative zero and schema key order", () => {
  const input = rule({ task: " \ud800 ", ruleID: "\u0085\udfff", effectiveAt: -0, revision: Number.MAX_SAFE_INTEGER })
  const parsed = parseDailyScheduleRule({ ...input, cron: undefined, scheduleEnabled: undefined, missedRunPolicy: undefined })
  expect(Object.keys(parsed)).toEqual(["schemaVersion", "cron", "scheduleEnabled", ...Object.keys(input).slice(1)])
  expect(parsed.task).toBe(input.task)
  expect(parsed.ruleID).toBe(input.ruleID)
  expect(parsed.effectiveAt).toBe(-0)
  expect(parsed.missedRunPolicy).toBe("skip")
  expect(Object.hasOwn(parseDailyScheduleRule(input), "cron")).toBe(false)
  const version2 = rule({ schemaVersion: 2 })
  expect(() => parseDailyScheduleRule({ ...version2, cron: "😀".repeat(160) })).toThrow("Invalid five-field cron expression")
  expect(() => parseDailyScheduleRule({ ...version2, cron: "😀".repeat(160) + "x" })).toThrow("Invalid daily schedule rule")
})

test("daily rule reads declared getters once in order even after an invalid field", () => {
  const seen: string[] = []
  const input = Object.create(rule({ revision: 0 }))
  Object.defineProperties(input, {
    timeZone: { get() { seen.push("zone"); return "UTC" } },
    cron: { get() { seen.push("cron"); return undefined } },
    missedRunPolicy: { get() { throw new Error("policy getter") } },
  })
  expect(() => parseDailyScheduleRule(input)).toThrow("policy getter")
  expect(seen).toEqual(["cron", "zone"])
  const inherited = Object.create(rule({ schemaVersion: 2, scheduleEnabled: false }))
  expect(parseDailyScheduleRule(inherited)).toEqual(rule({ schemaVersion: 2, scheduleEnabled: false }))
  Object.defineProperty(inherited, "extra", { enumerable: true, get() { throw new Error("extra getter") } })
  expect(() => parseDailyScheduleRule(Object.create(inherited))).toThrow("Invalid daily schedule rule")
})

test("daily validation rejects unsafe primitives without invoking serialization or coercion", () => {
  const secret = { toJSON() { throw new Error("secret") }, valueOf() { throw new Error("secret") } }
  for (const patch of [
    { revision: secret }, { revision: 2 ** 53 }, { revision: 1.5 }, { effectiveAt: 253402300800000 },
    { task: secret }, { task: "\ufeff" }, { ruleID: "a\u007f" }, { ruleID: "\u00a0a" }, { enabled: 1 },
    { missedRunPolicy: null }, { scheduleEnabled: null }, { cron: 1n }, { ["__proto__"]: secret },
  ]) expect(() => parseDailyScheduleRule({ ...rule(), ...patch })).toThrow("Invalid daily schedule rule")
  const paused = rule({ enabled: false })
  for (const now of [NaN, Infinity, 0.5, 253402300800000]) {
    expect(() => planDailySchedule(paused, { now })).toThrow("Invalid schedule evaluation time")
  }
})

test("cursor projection reads only the chosen fields and preserves native failures", () => {
  const seen: string[] = []
  const occurrence = {
    get localDate() { seen.push("date"); return "unchanged" },
    get dueAt() { seen.push("instant"); return instant("2026-11-01T06:30:59Z") },
  }
  const input = {
    get cron() { seen.push("cron"); return "* * * * *" },
    get timeZone() { seen.push("zone"); return "America/Toronto" },
  }
  expect(occurrenceCursor({ cron: null, get timeZone(): string { throw Error() } }, occurrence)).toBe("unchanged")
  expect(occurrenceCursor(input, occurrence)).toBe("2026-11-01T01:30")
  expect(seen).toEqual(["date", "cron", "zone", "instant"])
  expect(() => occurrenceCursor({ cron: "*", timeZone: "Mars/Test" }, occurrence)).toThrow(RangeError)
  expect(seen).toEqual(["date", "cron", "zone", "instant"])
  expect(() => occurrenceCursor(input, { localDate: "", dueAt: NaN })).toThrow(RangeError)
})

test("processed cursor keeps native coercions and ISO round trips before pause", () => {
  const paused = rule({ enabled: false })
  const plan = (processedThrough: unknown) => planDailySchedule(paused, { now: 0, processedThrough: processedThrough as string })
  for (const value of ["0000-02-29", "2000-02-29T23:59"]) expect(plan(value)).toEqual({ next: null, due: null })
  for (const value of ["1900-02-29", "2000-02-29T24:00", "2000-02-29T23:59Z", "2000-02-29\n", "２０００-02-29"]) {
    expect(() => plan(value)).toThrow("Invalid processed schedule date")
  }
  expect(() => plan(Symbol())).toThrow(TypeError)
  const seen: string[] = []
  const cursor = {
    [Symbol.toPrimitive](hint: string) { seen.push(hint); return "2000-02-29T12:00" },
    get length() { seen.push("length"); return 16 },
  }
  expect(() => plan(cursor)).toThrow("Invalid processed schedule date")
  expect(seen).toEqual(["string", "length", "default", "length"])
})
