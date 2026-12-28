import { feedbackReport as parseReport } from "./blood/api-harness-feedback-intake.js"

export const HARNESS_FEEDBACK_REPORT_PATH = "/api/harness-feedback/report"
export const HARNESS_FEEDBACK_WEBHOOK_PATH = "/api/webhooks/harness-feedback"
export const HARNESS_FEEDBACK_INTAKE_KEY = "harness-feedback-intake"
export const HARNESS_FEEDBACK_WORK_PREFIX = "harness-feedback:"
export const HARNESS_FEEDBACK_AGENT = "harness-feedback"
export const HARNESS_FEEDBACK_INTAKE_PATH = "/harness-feedback/report"
export const HARNESS_FEEDBACK_ADMISSION_PATH = "/harness-feedback/admit"
export const HARNESS_FEEDBACK_DEFER_PATH = "/harness-feedback/defer"
export const HARNESS_FEEDBACK_LABEL = "harness-feedback"
export const HARNESS_FEEDBACK_READY = "feedback-ready"

export const FEEDBACK_CATEGORIES = ["bug", "friction", "feature"] as const
export const FEEDBACK_TITLE_LIMIT = 100
export const FEEDBACK_DESCRIPTION_LIMIT = 2_000
export const FEEDBACK_REPORT_BYTES = 12_000

export const FEEDBACK_INSPECTION_INSTRUCTIONS = "Use the built-in read, grep, and glob tools for all checkout inspection. Use built-in editing tools for any justified change. Report shell-based validation as pending Review and finish with the evidence you gathered."

export interface HarnessFeedbackReport {
  category: typeof FEEDBACK_CATEGORIES[number]
  title: string
  description: string
}

export function feedbackReport(value: unknown): HarnessFeedbackReport | undefined {
  const result = parseReport(value)
  if (!result.present) return undefined
  const category = FEEDBACK_CATEGORIES.find(item => item === result.category)
  if (!category) return undefined
  return { category, title: result.title, description: result.description }
}
