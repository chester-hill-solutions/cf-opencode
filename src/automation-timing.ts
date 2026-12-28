import { z } from "zod"
import { automationTimingBackend as backend } from "./blood/api-automation-timing"
import {
  parseDailyScheduleRule, planDailySchedule, occurrenceCursor,
  type DailyOccurrence, type DailyScheduleRule,
} from "./automation-schedule"
import type { AutomationScope } from "./conversation-state"

// Build the exported Zod objects once. Zod owns getter traversal, string
// length semantics, optional-key presence, transforms and structured errors.
const schema = backend.automationTimingSchema()
const validators = {
  clock: z.string().regex(new RegExp(schema.clock)),
  zone: z.string().min(schema.minimum).max(schema.zoneLimit),
  optionalNullableCron: z.string().trim().min(schema.minimum).max(schema.cronLimit)
    .transform(text => backend.automationTimingNormalizeCron(text)).nullable().optional(),
  optionalCount: z.literal(schema.count).optional(),
  nullablePositiveInteger: z.number().int().positive().nullable(),
  optionalNullableUUID: z.string().uuid().nullable().optional(),
  nonempty: z.string().min(schema.minimum),
  nullableNonempty: z.string().min(schema.minimum).nullable(),
  trimmedNonempty: z.string().trim().min(schema.minimum),
  boolean: z.boolean(),
  optionalBoolean: z.boolean().optional(),
  optionalPolicy: z.enum(schema.policies).optional(),
  optionalNullableURL: z.string().max(schema.urlLimit).nullable().optional(),
}

function shape<T extends Record<string, keyof typeof validators>>(fields: T) {
  return Object.fromEntries(Object.entries(fields).map(([key, kind]) => [key, validators[kind]])) as {
    [K in keyof T]: (typeof validators)[T[K]]
  }
}

const timing = shape(schema.timing)
export const previewSchema = z.strictObject({ ...timing, ...shape(schema.preview) })
export const saveSchema = z.strictObject({ ...timing, ...shape(schema.save) })

type Update = z.infer<typeof saveSchema>
type Previous = { rule: DailyScheduleRule; scope: AutomationScope; slackDestination?: { url: string } }

interface SavedRulePlan {
  unchanged: boolean
  generateRuleID: boolean
  validateCronNext: boolean
  cronError: string
  rule: {
    schemaVersion: number
    cron?: string
    scheduleEnabled?: boolean
    ruleID: string | null
    revision: number
    effectiveAt: number
    task: string
    localTime: string
    timeZone: string
    enabled: boolean
    missedRunPolicy: "skip" | "catch-up-once"
  }
}

interface PreviewPlan {
  rule: {
    schemaVersion: number
    cron?: string
    scheduleEnabled?: boolean
    ruleID: string
    revision: number
    task: string
    enabled: boolean
    effectiveAt: number
    localTime: string
    timeZone: string
  }
  count: number
}

type PreviewResult = {
  nextRun: DailyOccurrence
  nextRuns?: DailyOccurrence[]
  description?: string
}

export function savedRule(input: Update, prior: Previous | undefined, now: number, destinationURL: string | null): DailyScheduleRule {
  const plan = backend.automationTimingSavedRulePlan<SavedRulePlan>(input, prior ?? null, now, destinationURL)
  const rule = parseDailyScheduleRule({
    ...plan.rule,
    ruleID: plan.generateRuleID ? crypto.randomUUID() : plan.rule.ruleID,
  })
  if (plan.validateCronNext && !planDailySchedule({ ...rule, enabled: true, scheduleEnabled: true }, { now }).next) {
    throw new Error(plan.cronError)
  }
  return rule
}

/** Use the production planner, advancing a local cursor without scheduling or recording runs. */
export function previewRuns(input: z.infer<typeof previewSchema>, now: number, processedThrough?: string): PreviewResult {
  const plan = backend.automationTimingPreviewPlan<PreviewPlan>(input, now)
  const nextRuns: DailyOccurrence[] = []
  for (let i = 0; i < plan.count; i++) {
    const { next } = planDailySchedule(plan.rule, { now, processedThrough })
    if (!next) break
    nextRuns.push(next)
    processedThrough = occurrenceCursor(input, next)
    now = next.dueAt
  }
  const projected = backend.automationTimingPreviewProject<PreviewResult>(input, nextRuns)
  if (projected.error) throw new Error(projected.error)
  return projected.result as PreviewResult
}
