import { describe, expect, test } from "bun:test"
import { describeTiming, frequency, persistedDraft, repeatAt, selectedDays, timing } from "../web/workspace/schedule-pattern"

const draft = { task: "Check status", localTime: "09:05", timeZone: "America/Toronto", missedRunPolicy: "skip" as const }

describe("automation editor timing", () => {
  test("recognizes reversible presets and preserves the selected weekdays through time changes", () => {
    expect(frequency(draft)).toBe("daily")
    const weekdays = repeatAt(draft, "weekdays")
    expect(weekdays.cron).toBe("5 9 * * 1-5")
    expect(frequency(persistedDraft(weekdays))).toBe("weekdays")
    const chosen = repeatAt(weekdays, "weekly", "15:30", [3, 1, 0])
    const saved = persistedDraft(repeatAt(chosen, "weekly", "00:05"))
    expect(saved.cron).toBe("5 0 * * 0,1,3")
    expect(selectedDays(saved)).toEqual([0, 1, 3])
    expect(frequency(saved)).toBe("weekly")
    expect(persistedDraft(repeatAt(chosen, "daily")).cron).toBeNull()
  })

  test("manual expressions survive reload even if the visible clock differs", () => {
    for (const cron of ["0 0 * * 1-5", "*/15 9-17 * * MON-FRI", "0 10 15 * SAT"]) {
      const current = { ...draft, cron }
      expect(frequency(current)).toBe("cron")
      expect(describeTiming(current)).toBeTruthy()
      expect(persistedDraft(current).cron).toBe(cron)
    }
  })

  test("does not invent a time or a day for invalid inputs", () => {
    expect(describeTiming(repeatAt(draft, "daily", ""))).toBeUndefined()
    expect(describeTiming(repeatAt(draft, "weekdays", "24:00"))).toBeUndefined()
    expect(describeTiming(repeatAt(draft, "weekly", "11:00", []))).toBeUndefined()
    expect(describeTiming({ ...draft, cron: "foo" })).toBeUndefined()
  })

  test("only submits timing fields for previews and excludes presentation metadata when saving", () => {
    const input = { ...repeatAt(draft, "weekdays"), scheduleEnabled: false }
    expect(timing(input)).toEqual({ localTime: draft.localTime, timeZone: draft.timeZone, cron: "5 9 * * 1-5" })
    expect(persistedDraft(input)).toEqual({ ...draft, cron: input.cron, scheduleEnabled: false })
  })
})
