import { callJson, isolatedJson, wasm } from "./runtime.js"

export interface AutomationTimingCadence {
  schemaVersion: 1 | 2
  cron?: string
  scheduleEnabled?: boolean
}

export interface AutomationTimingPreviewProjection<T> {
  error: string | null
  result: T | null
}

/** Automation-timing decisions live in blood/backend/automation_timing.blood. */
export const automationTimingBackend = {
  automationTimingSchema() {
    return callJson<{
      clock: string; minimum: number; zoneLimit: number; cronLimit: number; urlLimit: number
      count: 3; policies: ["skip", "catch-up-once"]
      timing: { localTime: "clock"; timeZone: "zone"; cron: "optionalNullableCron" }
      preview: { count: "optionalCount" }
      save: {
        expectedRevision: "nullablePositiveInteger"; expectedRuleID: "optionalNullableUUID"
        expectedProfileID: "nonempty"; expectedBindingID: "nullableNonempty"; task: "trimmedNonempty"
        enabled: "boolean"; scheduleEnabled: "optionalBoolean"; missedRunPolicy: "optionalPolicy"
        slackDelivery: "optionalBoolean"; expectedSlackDestinationURL: "optionalNullableURL"
      }
    }>({}, (p, l, o, ol) => wasm.automation_timing_schema(p, l, o, ol))
  },
  automationTimingNormalizeCron(text: string): string {
    const result = callJson<{ value: string }>({ text },
      (p, l, o, ol) => wasm.automation_timing_normalize_cron(p, l, o, ol))
    return result.value
  },
  automationTimingCadence(input: unknown): AutomationTimingCadence {
    return isolatedJson<AutomationTimingCadence>(input ?? {}, local => local.automation_timing_cadence)
  },
  automationTimingSameSchedule(input: unknown, prior: unknown, destinationURL: string | null): boolean {
    return isolatedJson<boolean>({ input, prior, destinationURL }, local => local.automation_timing_same_schedule)
  },
  automationTimingSavedRulePlan<T>(input: unknown, prior: unknown, now: number, destinationURL: string | null): T {
    return isolatedJson<T>({ input, prior, now, destinationURL }, local => local.automation_timing_saved_rule_plan)
  },
  automationTimingPreviewPlan<T>(input: unknown, now: number): T {
    return callJson<T>({ input, now },
      (p, l, o, ol) => wasm.automation_timing_preview_plan(p, l, o, ol))
  },
  automationTimingPreviewProject<T>(input: unknown, nextRuns: unknown[]): AutomationTimingPreviewProjection<T> {
    return callJson<AutomationTimingPreviewProjection<T>>({ input, nextRuns },
      (p, l, o, ol) => wasm.automation_timing_preview_project(p, l, o, ol))
  },
}
