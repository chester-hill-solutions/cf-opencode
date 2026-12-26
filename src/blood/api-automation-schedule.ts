import { callText, wasm } from "./runtime.js"

interface Pattern {
  error: string
  months: number
  days: number
  week: number
  either: boolean
  hours: number
  low: number
  high: number
}

export interface ScheduleSearch {
  pattern: Pattern
  earliest: number
  now: number
  nowLocal: number
  activeLocal: number
  active: number
  catchUp: boolean
}

const decisions = ["reject", "next", "due", "catch-up", "missed"] as const

export const automationScheduleBackend = {
  schedulePattern(cron: string | undefined, time: string): Pattern {
    const hour = Number(time.slice(0, 2))
    const minute = Number(time.slice(3))
    return JSON.parse(callText((p, l, o, ol) => wasm.schedule_pattern(p, l, hour, minute, o, ol), cron ?? "")) as Pattern
  },
  scheduleStart(rule: { enabled: boolean; scheduleEnabled?: boolean; cron?: string }, timed: boolean, cursor: number) {
    return wasm.schedule_start(+rule.enabled, Number(rule.scheduleEnabled !== false), Number(Boolean(rule.cron)), +timed, cursor)
  },
  scheduleDay(search: ScheduleSearch, future: boolean, previous: number) {
    const { months, days, week, either } = search.pattern
    return wasm.schedule_day(months, days, week, +either, search.nowLocal, search.activeLocal, search.earliest, +future, previous)
  },
  scheduleMinute(search: ScheduleSearch, pass: { day: number; offset: number; future: boolean }, previous: number) {
    const { day, offset, future } = pass
    const { hours, low, high } = search.pattern
    return wasm.schedule_minute(hours, low, high, day, search.earliest, search.now, offset, +future, previous)
  },
  scheduleDisposition(search: ScheduleSearch, candidate: number, future: boolean) {
    return decisions[wasm.schedule_disposition(candidate, search.active, search.now, +future, +search.catchUp)]
  },
}
