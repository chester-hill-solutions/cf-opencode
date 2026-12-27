import { automationScheduleBackend as backend } from "./blood/api-automation-schedule"
import type { DailyScheduleRule, ScheduleSearch } from "./blood/api-automation-schedule"

const contract = backend.scheduleContract()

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
  if (!rule) throw new Error(contract.invalidRule)
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: rule.timeZone })
  } catch {
    throw new Error(contract.invalidZone)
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
  return new Date(local).toISOString().slice(0, contract.minuteWidth)
}

function processedLocal(cursor: string | undefined) {
  if (cursor === undefined) return -Infinity
  if (!contract.cursor.test(cursor)) throw new Error(contract.invalidCursor)
  const value = Date.parse(cursor.length === contract.dayWidth ? cursor : cursor + contract.minuteSuffix)
  if (!Number.isFinite(value) || new Date(value).toISOString().slice(0, cursor.length) !== cursor) {
    throw new Error(contract.invalidCursor)
  }
  return value
}

interface Calendar extends ScheduleSearch {
  format: Intl.DateTimeFormat
}

function resolveMinute(calendar: Calendar, local: number, offsets: number[], future: boolean) {
  for (const delta of offsets) {
    const dueAt = local - delta
    const observed = wallTime(calendar.format, dueAt)
    const disposition = backend.scheduleRoundTrip(calendar, { local, observed, dueAt }, future)
    if (disposition === "retry") continue
    if (disposition === "reject") break
    return { dueAt, disposition }
  }
  return undefined
}

function findOccurrence(calendar: Calendar, future: boolean, plan: DailySchedulePlan) {
  let day = NaN
  while (Number.isFinite(day = backend.scheduleDay(calendar, future, day))) {
    const { offsets, offset } = backend.scheduleOffsets(day, future, sample => wallTime(calendar.format, sample))
    const pass = { day, offset, future }
    let local = NaN
    while (Number.isFinite(local = backend.scheduleMinute(calendar, pass, local))) {
      const resolved = resolveMinute(calendar, local, offsets, future)
      if (!resolved) continue
      const { dueAt, disposition } = resolved
      const localDate = new Date(day).toISOString().slice(0, contract.dayWidth)
      if (disposition === "next") plan.next = { localDate, dueAt }
      else plan.due = { localDate, dueAt, disposition }
      return
    }
  }
}

export function planDailySchedule(ruleValue: unknown, options: { now: number; processedThrough?: string }): DailySchedulePlan {
  const { rule, pattern } = validatedSchedule(ruleValue)
  const { now, processedThrough } = options
  if (!backend.scheduleInstant(now)) throw new Error(contract.invalidTime)
  const cursor = processedLocal(processedThrough)
  const earliest = backend.scheduleStart(rule,
    processedThrough?.length === contract.minuteWidth, cursor)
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
