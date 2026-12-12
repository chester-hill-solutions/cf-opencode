import { z } from "zod"

const DAY_MS = 86_400_000
const MINUTE_MS = 60_000
const LATE_TOLERANCE_MS = 5 * MINUTE_MS
const LAST_DAY = Date.UTC(9999, 11, 31)
const LAST_INSTANT = LAST_DAY + DAY_MS - 1

const instantSchema = z.number().int().min(0).max(LAST_INSTANT)
const missedRunPolicy = z.enum(["skip", "catch-up-once"])
/** Local calendar weekdays, ISO Monday=1 through Sunday=7. */
export const scheduleWeekdays = z.array(z.number().int().min(1).max(7)).min(1).max(7)
  .refine(days => new Set(days).size === days.length)
  .transform(days => [...days].sort((a, b) => a - b))

const dailyRuleSchema = z.strictObject({
  schemaVersion: z.union([z.literal(1), z.literal(2)]),
  weekdays: scheduleWeekdays.optional(),
  ruleID: z.string().min(1).refine((id) => id === id.trim() && !Array.from(id).some(isControlCharacter)),
  revision: z.number().int().positive(),
  effectiveAt: instantSchema,
  enabled: z.boolean(),
  task: z.string().refine((task) => task.trim().length > 0),
  localTime: z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/),
  timeZone: z.string().regex(/^[A-Za-z][A-Za-z0-9_+/-]*$/),
  missedRunPolicy: missedRunPolicy.default("skip"),
}).refine(rule => (rule.schemaVersion === 2) === (rule.weekdays !== undefined))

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
  const result = dailyRuleSchema.safeParse(value)
  if (!result.success) throw new Error("Invalid daily schedule rule")
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: result.data.timeZone })
  } catch {
    throw new Error("Invalid daily schedule time zone")
  }
  return result.data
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

function localDay(format: Intl.DateTimeFormat, instant: number): number {
  return Math.floor(wallTime(format, instant) / DAY_MS) * DAY_MS
}

function dateString(day: number): string {
  return new Date(day).toISOString().slice(0, 10)
}

function earliestUnprocessedDay(cursor: string | undefined): number {
  if (cursor === undefined) return -Infinity
  if (!/^\d{4}-\d{2}-\d{2}$/.test(cursor)) throw new Error("Invalid processed schedule date")
  const day = Date.parse(`${cursor}T00:00:00Z`)
  if (!Number.isFinite(day) || dateString(day) !== cursor) throw new Error("Invalid processed schedule date")
  return day + DAY_MS
}

function resolveWallTime(format: Intl.DateTimeFormat, nominal: number): number {
  const offsets = new Set([-2, -1, 0, 1, 2].map((days) => {
    const sample = nominal + days * DAY_MS
    return wallTime(format, sample) - sample
  }))
  let earliest = Infinity
  // Round-trip each possible instant. A gap has no match and a fold uses the first match.
  for (const offset of offsets) {
    const candidate = nominal - offset
    if (wallTime(format, candidate) === nominal) earliest = Math.min(earliest, candidate)
  }
  return earliest
}

interface Calendar {
  rule: DailyScheduleRule
  format: Intl.DateTimeFormat
  timeInDay: number
  now: number
}

function occursOn(rule: DailyScheduleRule, localDate: number) {
  return !rule.weekdays || rule.weekdays.includes(new Date(localDate).getUTCDay() || 7)
}

function latestOccurrence(calendar: Calendar, today: number, earliestDay: number): PlannedDailyOccurrence | null {
  for (let day = Math.min(today, LAST_DAY); day >= earliestDay; day -= DAY_MS) {
    if (!occursOn(calendar.rule, day)) continue
    const dueAt = resolveWallTime(calendar.format, day + calendar.timeInDay)
    if (dueAt < calendar.rule.effectiveAt || dueAt > calendar.now) continue
    const missed = calendar.now - dueAt > LATE_TOLERANCE_MS
    const disposition = missed && calendar.rule.missedRunPolicy === "catch-up-once" ? "catch-up" : missed ? "missed" : "due"
    return { localDate: dateString(day), dueAt, disposition }
  }
  return null
}

function nextOccurrence(calendar: Calendar, firstDay: number): DailyOccurrence | null {
  for (let day = firstDay; day <= LAST_DAY; day += DAY_MS) {
    if (!occursOn(calendar.rule, day)) continue
    const dueAt = resolveWallTime(calendar.format, day + calendar.timeInDay)
    if (dueAt <= calendar.now || dueAt < calendar.rule.effectiveAt || dueAt > LAST_INSTANT) continue
    return { localDate: dateString(day), dueAt }
  }
  return null
}

export function planDailySchedule(ruleValue: unknown, options: { now: number; processedThrough?: string }): DailySchedulePlan {
  const rule = parseDailyScheduleRule(ruleValue)
  const { now, processedThrough } = options
  if (!instantSchema.safeParse(now).success) throw new Error("Invalid schedule evaluation time")
  const unprocessedDay = earliestUnprocessedDay(processedThrough)
  if (!rule.enabled) return { next: null, due: null }

  const format = formatWallTime(rule.timeZone)
  const timeInDay = (Number(rule.localTime.slice(0, 2)) * 60 + Number(rule.localTime.slice(3))) * MINUTE_MS
  const calendar = { rule, format, timeInDay, now }
  const today = localDay(format, now)
  const earliestDay = Math.max(unprocessedDay, localDay(format, rule.effectiveAt))
  return {
    next: nextOccurrence(calendar, Math.max(today, earliestDay)),
    due: latestOccurrence(calendar, today, earliestDay),
  }
}
