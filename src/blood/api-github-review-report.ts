import { bearerFacts } from "./device-credentials.js"
import { wasm } from "./runtime.js"
import { callDecodedJson, encodeBloodUndefined as encodeUndefined } from "./stored-json.js"

export interface GitHubReviewReportConstantsJson {
  systemInstructions: string
  maxTaskBytes: number
  maxReportChars: number
  maxCompletionTokens: number
  maxResponseBytes: number
  responseReadTimeoutMs: number
  requestTimeoutMs: number
}

export type GitHubReviewReportBlockReasonJson =
  | "wrong-repository"
  | "wrong-reviewer"
  | "wrong-pull-request"
  | "wrong-base-branch"
  | "draft"
  | "closed"
  | "missing-labels"
  | "superseded"
  | "base_changed"
  | "source_unavailable"
  | "invalid_brief"
  | "admission_denied"
  | "admission_unconfirmed"

export type GitHubReviewReportPrecheckJson =
  | { action: "blocked"; reason: GitHubReviewReportBlockReasonJson }
  | { action: "proceed" }

export interface GitHubReviewReportSourceJson {
  repository: string
  repositoryID: number
  pullNumber: number
  baseSHA: string
  headSHA: string
  mergeBaseSHA: string
  treeSHA: string
  sourceSHA256: string
}

export type GitHubReviewReportRecheckPlanJson =
  | { action: "blocked"; reason: GitHubReviewReportBlockReasonJson }
  | { action: "ok" }

export type GitHubReviewReportAdmissionGateJson =
  | { action: "blocked"; reason: "admission_unconfirmed" | "admission_denied" }
  | { action: "proceed" }

export interface GitHubReviewReportRequestPlanJson {
  method: "POST"
  headers: { authorization: string; "content-type": "application/json" }
  timeoutMs: number
  body: {
    model: string
    stream: false
    max_completion_tokens: number
    messages: Array<{ role: "system" | "user"; content: string }>
  }
}

export interface GitHubReviewReportFailurePlanJson {
  reason: "provider_unconfirmed" | "provider_not_contacted"
}

export interface GitHubReviewReportUsageJson {
  prompt_tokens: number
  completion_tokens: number
  total_tokens: number
  prompt_tokens_details?: { cached_tokens?: number } | null
}

export type GitHubReviewReportParseJson =
  | { kind: "reported"; report: string; usage: GitHubReviewReportUsageJson }
  | { kind: "unreported"; reason: "invalid_reply"; usage: GitHubReviewReportUsageJson | null }

export const githubReviewReportBackend = {
  githubReviewReportConstants(): GitHubReviewReportConstantsJson {
    return callDecodedJson<GitHubReviewReportConstantsJson>({}, (p, l, o, ol) =>
      wasm.github_review_report_constants(p, l, o, ol))
  },
  githubReviewReportValidBrief(input: { conversationID: unknown; task: unknown; model: unknown }): boolean {
    return callDecodedJson<boolean>(encodeUndefined(input), (p, l, o, ol) =>
      wasm.github_review_report_valid_brief(p, l, o, ol))
  },
  githubReviewReportPrecheck(input: {
    conversationID: unknown; task: unknown; model: unknown; rule: unknown; event: unknown
  }): GitHubReviewReportPrecheckJson {
    return callDecodedJson<GitHubReviewReportPrecheckJson>(encodeUndefined(input), (p, l, o, ol) =>
      wasm.github_review_report_precheck(p, l, o, ol))
  },
  githubReviewReportReviewerRequested(input: {
    reviewer: unknown; requestedUsers: unknown; requestedTeams: unknown
  }): boolean {
    return callDecodedJson<boolean>(encodeUndefined(input), (p, l, o, ol) =>
      wasm.github_review_report_reviewer_requested(p, l, o, ol))
  },
  githubReviewReportSourcePlan(input: GitHubReviewReportSourceJson): GitHubReviewReportSourceJson {
    return callDecodedJson<GitHubReviewReportSourceJson>(encodeUndefined(input), (p, l, o, ol) =>
      wasm.github_review_report_source_plan(p, l, o, ol))
  },
  githubReviewReportRecheckPlan(input: {
    available: boolean; match: unknown; baseSHA: string | null; sourceBaseSHA: string
  }): GitHubReviewReportRecheckPlanJson {
    return callDecodedJson<GitHubReviewReportRecheckPlanJson>(encodeUndefined(input), (p, l, o, ol) =>
      wasm.github_review_report_recheck_plan(p, l, o, ol))
  },
  githubReviewReportAdmissionGate(input: { present: boolean; admitted: unknown }): GitHubReviewReportAdmissionGateJson {
    return callDecodedJson<GitHubReviewReportAdmissionGateJson>(encodeUndefined(input), (p, l, o, ol) =>
      wasm.github_review_report_admission_gate(p, l, o, ol))
  },
  githubReviewReportRequestPlan(input: {
    model: string; token: string; task: string; content: string
  }): GitHubReviewReportRequestPlanJson {
    const { facts, restore } = bearerFacts(encodeUndefined(input), "root")
    const plan = callDecodedJson<GitHubReviewReportRequestPlanJson>(facts, wasm.github_review_report_request_plan)
    plan.headers.authorization = restore(plan.headers.authorization)
    return plan
  },
  githubReviewReportFailurePlan(input: { contacted: boolean }): GitHubReviewReportFailurePlanJson {
    return callDecodedJson<GitHubReviewReportFailurePlanJson>(encodeUndefined(input), (p, l, o, ol) =>
      wasm.github_review_report_failure_plan(p, l, o, ol))
  },
  githubReviewReportParse(input: { value: unknown }): GitHubReviewReportParseJson {
    return callDecodedJson<GitHubReviewReportParseJson>(encodeUndefined(input), (p, l, o, ol) =>
      wasm.github_review_report_parse(p, l, o, ol))
  },
}
