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

function titleText(value: unknown): string | undefined {
  if (typeof value !== "string") return
  const text = value.trim()
  if (text && text.length <= FEEDBACK_TITLE_LIMIT && !/[\p{Cc}\p{Cf}]/u.test(text)) return text
  return undefined
}

function descriptionText(value: unknown): string | undefined {
  if (typeof value !== "string") return
  const text = value.replace(/\r\n?/g, "\n").trim()
  if (text && text.length <= FEEDBACK_DESCRIPTION_LIMIT && !/[\p{Cc}\p{Cf}]/u.test(text.replace(/[\n\t]/g, ""))) return text
  return undefined
}

export function feedbackReport(value: unknown): HarnessFeedbackReport | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return
  const input = value as Record<string, unknown>
  if (Object.keys(input).length !== 3) return
  const category = FEEDBACK_CATEGORIES.find(item => item === input.category)
  const title = titleText(input.title), description = descriptionText(input.description)
  if (category && title && description) return { category, title, description }
  return undefined
}
