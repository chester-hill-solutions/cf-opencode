import { callJson, wasm } from "./runtime.js"

export interface ConversationJobRetryJson {
  maxAttempts: number
  baseDelayMs: number
  maxDelayMs: number
}

export interface ConversationJobPushJson {
  id: string
  fn: string
  time: number
  payload: Record<string, unknown>
  singleflight: boolean
  recoveryLoop: boolean
  retry: ConversationJobRetryJson
}

export type ConversationJobsScheduleValidationJson =
  | { ok: true; id: string; fn: string }
  | { ok: false; error: string }

export type ConversationJobsSchedulePlanJson =
  | { ok: true; job: ConversationJobPushJson }
  | { ok: false; error: string }

export interface ConversationJobScheduleInputJson {
  kind: string
  time: number
  payload: unknown
  prior: unknown
  now: number
}

export type ConversationJobKindJson =
  | "turn:observe"
  | "admission:retry"
  | "checkpoint:retry"
  | "recovery:wake"
  | "legacy:bootstrap"
  | "lease:renew"
  | "container:idle"
  | "check:notify"
  | "reply:deliver"
  | "workspace:sync"
  | "automation:run"
  | "github-review:run"
  | "harness-feedback:verify"

export type ConversationJobsDispatchPlanJson =
  | { matched: false }
  | {
      matched: true
      kind: ConversationJobKindJson
      handler: string
      payload: unknown
    }

export const conversationJobsBackend = {
  conversationJobsScheduleValidate(kind: string, time: number): ConversationJobsScheduleValidationJson {
    return callJson({ kind, time }, (p, l, o, ol) => wasm.conversation_jobs_schedule_validate(p, l, o, ol))
  },
  conversationJobsSchedulePlan(input: ConversationJobScheduleInputJson): ConversationJobsSchedulePlanJson {
    return callJson(input, (p, l, o, ol) => wasm.conversation_jobs_schedule_plan(p, l, o, ol))
  },
  conversationJobsDispatchPlan(fn: string, payload: unknown): ConversationJobsDispatchPlanJson {
    return callJson({ fn, payload }, (p, l, o, ol) => wasm.conversation_jobs_dispatch_plan(p, l, o, ol))
  },
}