import { z } from "zod"
import { backend } from "./blood/backend"
import {
  parseDailyScheduleRule, planDailySchedule, occurrenceCursor,
  type DailyOccurrence, type DailyScheduleRule,
} from "./automation-schedule"
import type { AutomationScope } from "./conversation-state"

const timing = {
  localTime: z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/),
  timeZone: z.string().min(1).max(128),
  cron: z.string().trim().min(1).max(160).transform(text => backend.automationTimingNormalizeCron(text)).nullable().optional(),
}

export const previewSchema = z.strictObject({ ...timing, count: z.literal(3).optional() })

export const saveSchema = z.strictObject({
  ...timing,
  expectedRevision: z.number().int().positive().nullable(),
  expectedRuleID: z.string().uuid().nullable().optional(),
  expectedProfileID: z.string().min(1),
  expectedBindingID: z.string().min(1).nullable(),
  task: z.string().trim().min(1),
  enabled: z.boolean(),
  scheduleEnabled: z.boolean().optional(),
  missedRunPolicy: z.enum(["skip", "catch-up-once"]).optional(),
  slackDelivery: z.boolean().optional(),
  expectedSlackDestinationURL: z.string().max(512).nullable().optional(),
})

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
