import { bool, codePointLength, callText, wasm, writeTriple } from "./runtime.js"

export type MissedRunPolicy = "skip" | "catch-up-once"
export type DailyScheduleRule = {
  schemaVersion: 1 | 2
  cron?: string | undefined
  scheduleEnabled?: boolean | undefined
  ruleID: string
  revision: number
  effectiveAt: number
  enabled: boolean
  task: string
  localTime: string
  timeZone: string
  missedRunPolicy: MissedRunPolicy
}

const fields = {
  schemaVersion: "number", cron: "string", scheduleEnabled: "boolean", ruleID: "string", revision: "number",
  effectiveAt: "number", enabled: "boolean", task: "string", localTime: "string", timeZone: "string", missedRunPolicy: "string",
} as const satisfies Record<keyof DailyScheduleRule, string>

type RuleInput = Omit<DailyScheduleRule, "schemaVersion" | "missedRunPolicy"> & {
  schemaVersion: number
  missedRunPolicy: string | undefined
}

function acceptsUndefined(key: keyof DailyScheduleRule) {
  return key === "cron" || key === "scheduleEnabled" || key === "missedRunPolicy"
}

function hasExtraFields(input: object) {
  let extra = false
  for (const key in input) if (!Object.hasOwn(fields, key)) extra = true
  return extra
}

// Read in schema order, including inherited fields and explicitly present
// undefined. Never stringify the caller, invoke toJSON, or read extra values.
function snapshot(input: object): RuleInput | undefined {
  const rule: Record<string, unknown> = {}
  let valid = true
  for (const key of Object.keys(fields) as (keyof DailyScheduleRule)[]) {
    const value: unknown = Reflect.get(input, key)
    if (key !== "missedRunPolicy" && !(key in input)) {
      if (!acceptsUndefined(key)) valid = false
      continue
    }
    rule[key] = value
    if (value === undefined && acceptsUndefined(key)) continue
    if (typeof value !== fields[key]) valid = false
  }
  return !hasExtraFields(input) && valid ? rule as RuleInput : undefined
}

// Only send facts about potentially sensitive task and identifier text.
// Keep original UTF-16 strings and numeric values (including -0) for output.
function validateRule(rule: RuleInput): DailyScheduleRule | undefined {
  const { ruleID, cron, scheduleEnabled, missedRunPolicy } = rule
  const trimmed = ruleID === ruleID.trim()
  const control = trimmed && Array.from(ruleID).some(isControlCharacter)
  const taskLength = rule.task.trim().length
  const text = writeTriple(rule.localTime, rule.timeZone, missedRunPolicy ?? "")
  const policy = wasm.schedule_rule(
    rule.schemaVersion, cron === undefined ? -1 : codePointLength(cron), +(scheduleEnabled !== undefined),
    ruleID.length, +trimmed, +control, taskLength,
    rule.revision, rule.effectiveAt, +(missedRunPolicy !== undefined),
    text.firstPointer, text.firstLength, text.secondPointer, text.secondLength, text.thirdPointer, text.thirdLength,
  )
  if (!policy) return
  rule.missedRunPolicy = policy === 1 ? "skip" : "catch-up-once"
  return rule as DailyScheduleRule
}

function isControlCharacter(character: string): boolean {
  const code = character.charCodeAt(0)
  return code <= 31 || code === 127
}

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
  dailyScheduleRule(input: unknown): DailyScheduleRule | undefined {
    if (!input || typeof input !== "object" || Array.isArray(input)) return
    const rule = snapshot(input)
    return rule && validateRule(rule)
  },
  scheduleInstant(value: unknown): boolean {
    return typeof value === "number" && bool(wasm.schedule_instant(value))
  },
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
