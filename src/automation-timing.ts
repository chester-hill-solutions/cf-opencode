import { z } from "zod"
import { parseCron } from "./automation-cron"
import {
  parseDailyScheduleRule, planDailySchedule, occurrenceCursor,
  type DailyOccurrence, type DailyScheduleRule,
} from "./automation-schedule"
import type { AutomationScope } from "./conversation-state"

const timing = {
  localTime: z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/),
  timeZone: z.string().min(1).max(128),
  cron: z.string().trim().min(1).max(160).transform(text => text.toUpperCase().replace(/[ \t]+/g, " ")).nullable().optional(),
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

function cadence(input: { cron?: string | null; scheduleEnabled?: boolean }) {
  if (!input.cron && input.scheduleEnabled !== false) return { schemaVersion: 1 }
  return { schemaVersion: 2, ...(input.cron && { cron: input.cron }), scheduleEnabled: input.scheduleEnabled ?? true }
}

function sameSchedule(input: Update, prior: Previous, destinationURL: string | null) {
  const { rule, scope } = prior
  return JSON.stringify([
    scope.profileID, scope.bindingID, rule.task, rule.localTime, rule.timeZone,
    rule.enabled, rule.missedRunPolicy, prior.slackDestination?.url ?? null, cadence(rule),
  ]) === JSON.stringify([
    input.expectedProfileID, input.expectedBindingID, input.task, input.localTime, input.timeZone,
    input.enabled, input.missedRunPolicy ?? "skip", destinationURL, cadence(input),
  ])
}

export function savedRule(input: Update, prior: Previous | undefined, now: number, destinationURL: string | null): DailyScheduleRule {
  const unchanged = prior !== undefined && sameSchedule(input, prior, destinationURL)
  const rule = parseDailyScheduleRule({
    ...cadence(input),
    ruleID: prior?.rule.ruleID ?? crypto.randomUUID(),
    revision: prior ? prior.rule.revision + (unchanged ? 0 : 1) : 1,
    effectiveAt: unchanged ? prior.rule.effectiveAt : now,
    task: input.task,
    localTime: input.localTime,
    timeZone: input.timeZone,
    enabled: input.enabled,
    missedRunPolicy: input.missedRunPolicy ?? "skip",
  })
  if (rule.cron && !planDailySchedule({ ...rule, enabled: true, scheduleEnabled: true }, { now }).next) {
    throw new Error("No future cron occurrence")
  }
  return rule
}

/** Use the production planner, advancing a local cursor without scheduling or recording runs. */
export function previewRuns(input: z.infer<typeof previewSchema>, now: number, processedThrough?: string) {
  const rule = {
    ...cadence(input), ruleID: "preview", revision: 1, task: "Preview", enabled: true,
    effectiveAt: now, localTime: input.localTime, timeZone: input.timeZone,
  }
  const nextRuns: DailyOccurrence[] = []
  for (let i = 0; i < (input.count ?? 1); i++) {
    const { next } = planDailySchedule(rule, { now, processedThrough })
    if (!next) break
    nextRuns.push(next)
    processedThrough = occurrenceCursor(input, next)
    now = next.dueAt
  }
  if (input.cron && !nextRuns.length) throw new Error("No future occurrence")
  const description = input.cron ? parseCron(input.cron).description : "Every day at " + input.localTime
  return { nextRun: nextRuns[0] ?? null, ...(input.count && { nextRuns, description }) }
}
