import { z } from "zod"
import { backend } from "./blood/backend"
import type { ScheduleSearch } from "./blood/api-automation-schedule"

const DAY_MS = 86_400_000
const LAST_DAY = Date.UTC(9999, 11, 31)
const LAST_INSTANT = LAST_DAY + DAY_MS - 1

const instantSchema = z.number().int().min(0).max(LAST_INSTANT)
const missedRunPolicy = z.enum(["skip", "catch-up-once"])
const dailyRuleSchema = z.strictObject({
  schemaVersion: z.union([z.literal(1), z.literal(2)]),
  cron: z.string().min(1).max(160).optional(),
  scheduleEnabled: z.boolean().optional(),
  ruleID: z.string().min(1).refine((id) => id === id.trim() && !Array.from(id).some(isControlCharacter)),
  revision: z.number().int().positive(),
  effectiveAt: instantSchema,
  enabled: z.boolean(),
  task: z.string().refine((task) => task.trim().length > 0),
  localTime: z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/),
  timeZone: z.string().regex(/^[A-Za-z][A-Za-z0-9_+/-]*$/),
  missedRunPolicy: missedRunPolicy.default("skip"),
}).refine(rule => (rule.schemaVersion === 2) === (rule.cron !== undefined || rule.scheduleEnabled !== undefined))

export type MissedRunPolicy = z.infer<typeof missedRunPolicy>
export type DailyScheduleRule = z.infer<typeof dailyRuleSchema>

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

function isControlCharacter(character: string): boolean {
  const code = character.charCodeAt(0)
  return code <= 31 || code === 127
}

export function parseDailyScheduleRule(value: unknown): DailyScheduleRule {
  return validatedSchedule(value).rule
}

function validatedSchedule(value: unknown) {
  const result = dailyRuleSchema.safeParse(value)
  if (!result.success) throw new Error("Invalid daily schedule rule")
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: result.data.timeZone })
  } catch {
    throw new Error("Invalid daily schedule time zone")
  }
  const pattern = backend.schedulePattern(result.data.cron, result.data.localTime)
  if (pattern.error) throw new Error(pattern.error)
  return { rule: result.data, pattern }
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
  if (!instantSchema.safeParse(now).success) throw new Error("Invalid schedule evaluation time")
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
