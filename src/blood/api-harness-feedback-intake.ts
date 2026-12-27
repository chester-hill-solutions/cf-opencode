import type { FeedbackReportJson } from "./types.js"
import { callJson, wasm } from "./runtime.js"

export interface HarnessFeedbackIntakeResponsePlanJson {
  status: number
  json: boolean
  body: unknown
  allow: string | null
  cacheControl: string | null
}

export interface HarnessFeedbackIntakeConstantsJson {
  dailyIssueLimit: number
  quotaKey: string
  issueKeyPrefix: string
}

export type HarnessFeedbackIntakeGateJson =
  | { action: "continue"; response: null }
  | { action: "reply"; response: HarnessFeedbackIntakeResponsePlanJson }

export interface HarnessFeedbackIntakeKeyJson {
  key: string
}

export type HarnessFeedbackIntakePriorClaimJson =
  | { done: false; response: null }
  | { done: true; response: HarnessFeedbackIntakeResponsePlanJson }

export type HarnessFeedbackIntakeQuotaClaimJson =
  | { action: "new"; put: Record<string, unknown>; response: null }
  | { action: "daily-limit"; put: null; response: HarnessFeedbackIntakeResponsePlanJson }

export type HarnessFeedbackIntakeWritePlanJson =
  | { action: "store"; record: unknown; response: HarnessFeedbackIntakeResponsePlanJson }
  | { action: "delete"; record: null; response: HarnessFeedbackIntakeResponsePlanJson }
  | { action: "reply"; record: null; response: HarnessFeedbackIntakeResponsePlanJson }

export function feedbackReport(value: unknown): FeedbackReportJson {
  return callJson(value, wasm.feedback_report)
}

export const harnessFeedbackIntakeBackend = {
  harnessFeedbackIntakeConstants(input: Record<string, never>): HarnessFeedbackIntakeConstantsJson {
    return callJson(input, (p, l, o, ol) => wasm.harness_feedback_intake_constants(p, l, o, ol))
  },
  harnessFeedbackIntakeAvailabilityGate(input: {
    repository: string | null
    token: string | null
  }): HarnessFeedbackIntakeGateJson {
    return callJson(input, (p, l, o, ol) => wasm.harness_feedback_intake_availability_gate(p, l, o, ol))
  },
  harnessFeedbackIntakeMethodGate(input: { method: string }): HarnessFeedbackIntakeGateJson {
    return callJson(input, (p, l, o, ol) => wasm.harness_feedback_intake_method_gate(p, l, o, ol))
  },
  harnessFeedbackIntakeInvalidReportPlan(input: Record<string, never>): HarnessFeedbackIntakeResponsePlanJson {
    return callJson(input, (p, l, o, ol) => wasm.harness_feedback_intake_invalid_report_plan(p, l, o, ol))
  },
  harnessFeedbackIntakeStorageKey(input: { repository: string; reference: string }): HarnessFeedbackIntakeKeyJson {
    return callJson(input, (p, l, o, ol) => wasm.harness_feedback_intake_storage_key(p, l, o, ol))
  },
  harnessFeedbackIntakePriorClaim(input: {
    prior: unknown
    reference: string
  }): HarnessFeedbackIntakePriorClaimJson {
    return callJson(input, (p, l, o, ol) => wasm.harness_feedback_intake_prior_claim(p, l, o, ol))
  },
  harnessFeedbackIntakeQuotaClaim(input: {
    key: string
    quota: unknown
    day: string
  }): HarnessFeedbackIntakeQuotaClaimJson {
    return callJson(input, (p, l, o, ol) => wasm.harness_feedback_intake_quota_claim(p, l, o, ol))
  },
  harnessFeedbackIntakeWritePlan(input: {
    key: string
    write: unknown
    reference: string
  }): HarnessFeedbackIntakeWritePlanJson {
    return callJson(input, (p, l, o, ol) => wasm.harness_feedback_intake_write_plan(p, l, o, ol))
  },
}
