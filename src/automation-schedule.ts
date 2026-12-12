import { z } from "zod"
import { parseCron } from "./automation-cron"

const DAY_MS = 86_400_000
const MINUTE_MS = 60_000
const LATE_TOLERANCE_MS = 5 * MINUTE_MS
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
  const result = dailyRuleSchema.safeParse(value)
  if (!result.success) throw new Error("Invalid daily schedule rule")
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: result.data.timeZone })
  } catch {
    throw new Error("Invalid daily schedule time zone")
  }
  if (result.data.cron) parseCron(result.data.cron)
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

/** v1 cursors consume a local day. A cron cursor consumes exactly one local minute. */
export function occurrenceCursor(rule: { cron?: string | null; timeZone: string }, occurrence: DailyOccurrence) {
  if (!rule.cron) return occurrence.localDate
  const local = wallTime(formatWallTime(rule.timeZone), occurrence.dueAt)
  return new Date(local).toISOString().slice(0, 16)
}

function earliestLocal(cursor: string | undefined, cron: boolean) {
  if (cursor === undefined) return -Infinity
  const format = /^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2})?$/
  if (!format.test(cursor)) throw new Error("Invalid processed schedule date")
  const value = Date.parse(cursor.length === 10 ? cursor : cursor + ":00Z")
  if (!Number.isFinite(value) || new Date(value).toISOString().slice(0, cursor.length) !== cursor) {
    throw new Error("Invalid processed schedule date")
  }
  if (cron && cursor.length > 10) return value + MINUTE_MS
  return Math.floor(value / DAY_MS) * DAY_MS + DAY_MS
}

function dayOffsets(format: Intl.DateTimeFormat, day: number) {
  return [...new Set([-2, -1, 0, 1, 2].map(delta => {
    const sample = day + delta * DAY_MS
    return wallTime(format, sample) - sample
  }))].sort((a, b) => b - a)
}

interface Calendar {
  format: Intl.DateTimeFormat
  minutes: number[]
  matches?: (date: Date) => boolean
  earliest: number
  effectiveAt: number
  now: number
}

/** Offsets descending means the first round trip wins a fold. No match means a gap. */
function resolveMinute(calendar: Calendar, offsets: number[], local: number, future: boolean) {
  if (local < calendar.earliest) return
  const boundary = local - Number(future ? offsets.at(-1) : offsets[0])
  if ((boundary > calendar.now) !== future) return
  for (const offset of offsets) {
    const candidate = local - offset
    if (wallTime(calendar.format, candidate) !== local) continue
    if (candidate < calendar.effectiveAt || candidate > LAST_INSTANT) return
    return (candidate > calendar.now) === future ? candidate : undefined
  }
  return undefined
}

function onDay(calendar: Calendar, day: number, future: boolean) {
  if (calendar.matches && !calendar.matches(new Date(day))) return
  const offsets = dayOffsets(calendar.format, day)
  const minutes = calendar.minutes
  for (let i = 0; i < minutes.length; i++) {
    const minute = minutes[future ? i : minutes.length - 1 - i]
    const dueAt = resolveMinute(calendar, offsets, day + Number(minute) * MINUTE_MS, future)
    if (dueAt !== undefined) return { localDate: dateString(day), dueAt }
  }
  return undefined
}

function nearest(calendar: Calendar, future: boolean): DailyOccurrence | null {
  const today = localDay(calendar.format, calendar.now)
  const first = Math.max(Math.floor(calendar.earliest / DAY_MS) * DAY_MS, localDay(calendar.format, calendar.effectiveAt))
  const start = future ? Math.max(first, today) : Math.min(today, LAST_DAY)
  // Bound invalid expressions and still cross a non-leap century when looking for Feb 29.
  for (let i = 0; i <= 366 * 9; i++) {
    const day = start + (future ? i : -i) * DAY_MS
    if (day < first || day > LAST_DAY) break
    const occurrence = onDay(calendar, day, future)
    if (occurrence) return occurrence
  }
  return null
}

function dueNow(calendar: Calendar, policy: MissedRunPolicy): PlannedDailyOccurrence | null {
  const due = nearest(calendar, false)
  if (!due) return null
  const missed = calendar.now - due.dueAt > LATE_TOLERANCE_MS
  return { ...due, disposition: missed && policy === "catch-up-once" ? "catch-up" : missed ? "missed" : "due" }
}

export function planDailySchedule(ruleValue: unknown, options: { now: number; processedThrough?: string }): DailySchedulePlan {
  const rule = parseDailyScheduleRule(ruleValue)
  const { now, processedThrough } = options
  if (!instantSchema.safeParse(now).success) throw new Error("Invalid schedule evaluation time")
  const earliest = earliestLocal(processedThrough, Boolean(rule.cron))
  if (!rule.enabled || rule.scheduleEnabled === false) return { next: null, due: null }
  const cron = rule.cron ? parseCron(rule.cron) : null
  const minute = Number(rule.localTime.slice(0, 2)) * 60 + Number(rule.localTime.slice(3))
  const calendar = {
    format: formatWallTime(rule.timeZone), minutes: cron?.minutes ?? [minute], matches: cron?.matches,
    now, earliest, effectiveAt: rule.effectiveAt,
  }
  return { next: nearest(calendar, true), due: dueNow(calendar, rule.missedRunPolicy) }
}
