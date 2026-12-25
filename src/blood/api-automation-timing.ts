import { callJson, wasm } from "./runtime.js"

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
  automationTimingNormalizeCron(text: string): string {
    const result = callJson<{ value: string }>({ text },
      (p, l, o, ol) => wasm.automation_timing_normalize_cron(p, l, o, ol))
    return result.value
  },
  automationTimingCadence(input: unknown): AutomationTimingCadence {
    return callJson<AutomationTimingCadence>(input ?? {},
      (p, l, o, ol) => wasm.automation_timing_cadence(p, l, o, ol))
  },
  automationTimingSameSchedule(input: unknown, prior: unknown, destinationURL: string | null): boolean {
    return callJson<boolean>({ input, prior, destinationURL },
      (p, l, o, ol) => wasm.automation_timing_same_schedule(p, l, o, ol))
  },
  automationTimingSavedRulePlan<T>(input: unknown, prior: unknown, now: number, destinationURL: string | null): T {
    return callJson<T>({ input, prior, now, destinationURL },
      (p, l, o, ol) => wasm.automation_timing_saved_rule_plan(p, l, o, ol))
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
