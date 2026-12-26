import { backend } from "./blood/backend"
import type { DailyScheduleRule, ScheduleSearch } from "./blood/api-automation-schedule"

const DAY_MS = 86_400_000

export type { DailyScheduleRule, MissedRunPolicy } from "./blood/api-automation-schedule"

export interface DailyOccurrence {
  localDate: string
  dueAt: number
}

export interface PlannedDailyOccurrence extends DailyOccurrence {
  disposition: "due" | "catch-up" | "missed"
}

export interface DailySchedulePlan {
  next: DailyOccurrence | null
  due: PlannedDailyOccurrence | null
}

export function parseDailyScheduleRule(value: unknown): DailyScheduleRule {
  return validatedSchedule(value).rule
}

function validatedSchedule(value: unknown) {
  const rule = backend.dailyScheduleRule(value)
  if (!rule) throw new Error("Invalid daily schedule rule")
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: rule.timeZone })
  } catch {
    throw new Error("Invalid daily schedule time zone")
  }
  const pattern = backend.schedulePattern(rule.cron, rule.localTime)
  if (pattern.error) throw new Error(pattern.error)
  return { rule, pattern }
}

function formatWallTime(timeZone: string): Intl.DateTimeFormat {
  return new Intl.DateTimeFormat("en-US-u-ca-gregory-nu-latn", {
    timeZone, year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23",
  })
}

// Treat the local clock fields as UTC for arithmetic on the calendar.
function wallTime(format: Intl.DateTimeFormat, instant: number): number {
  const parts = Object.fromEntries(format.formatToParts(instant).map(({ type, value }) => [type, Number(value)]))
  return Date.UTC(Number(parts.year), Number(parts.month) - 1, parts.day, parts.hour, parts.minute, parts.second)
}

/** v1 cursors consume a local day. A cron cursor consumes exactly one local minute. */
export function occurrenceCursor(rule: { cron?: string | null; timeZone: string }, occurrence: DailyOccurrence) {
  if (!rule.cron) return occurrence.localDate
  const local = wallTime(formatWallTime(rule.timeZone), occurrence.dueAt)
  return new Date(local).toISOString().slice(0, 16)
}

function processedLocal(cursor: string | undefined) {
  if (cursor === undefined) return -Infinity
  const format = /^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2})?$/
  if (!format.test(cursor)) throw new Error("Invalid processed schedule date")
  const value = Date.parse(cursor.length === 10 ? cursor : cursor + ":00Z")
  if (!Number.isFinite(value) || new Date(value).toISOString().slice(0, cursor.length) !== cursor) {
    throw new Error("Invalid processed schedule date")
  }
  return value
}

function dayOffsets(format: Intl.DateTimeFormat, day: number) {
  return [...new Set([-2, -1, 0, 1, 2].map(delta => {
    const sample = day + delta * DAY_MS
    return wallTime(format, sample) - sample
  }))].sort((a, b) => b - a)
}

interface Calendar extends ScheduleSearch {
  format: Intl.DateTimeFormat
}

function findOccurrence(calendar: Calendar, future: boolean, plan: DailySchedulePlan) {
  let day = NaN
  while (Number.isFinite(day = backend.scheduleDay(calendar, future, day))) {
    const offsets = dayOffsets(calendar.format, day)
    const offset = Number(future ? offsets.at(-1) : offsets[0])
    const pass = { day, offset, future }
    let local = NaN
    while (Number.isFinite(local = backend.scheduleMinute(calendar, pass, local))) {
      // Even a rejected first fold consumes the minute. A gap has no round trip.
      const first = offsets.find(delta => wallTime(calendar.format, local - delta) === local)
      if (first === undefined) continue
      const dueAt = local - first
      const disposition = backend.scheduleDisposition(calendar, dueAt, future)
      if (disposition === "reject") continue
      const localDate = new Date(day).toISOString().slice(0, 10)
      if (disposition === "next") plan.next = { localDate, dueAt }
      else plan.due = { localDate, dueAt, disposition }
      return
    }
  }
}

export function planDailySchedule(ruleValue: unknown, options: { now: number; processedThrough?: string }): DailySchedulePlan {
  const { rule, pattern } = validatedSchedule(ruleValue)
  const { now, processedThrough } = options
  if (!backend.scheduleInstant(now)) throw new Error("Invalid schedule evaluation time")
  const cursor = processedLocal(processedThrough)
  const earliest = backend.scheduleStart(rule,
    processedThrough?.length === 16, cursor)
  const plan: DailySchedulePlan = { next: null, due: null }
  if (Number.isNaN(earliest)) return plan
  const format = formatWallTime(rule.timeZone)
  const calendar = {
    format, pattern, earliest, now, active: rule.effectiveAt, catchUp: rule.missedRunPolicy === "catch-up-once",
    nowLocal: wallTime(format, now), activeLocal: wallTime(format, rule.effectiveAt),
  }
  findOccurrence(calendar, true, plan)
  findOccurrence(calendar, false, plan)
  return plan
}
