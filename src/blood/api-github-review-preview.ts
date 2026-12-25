import { callJson, wasm } from "./runtime.js"

export interface GitHubReviewPreviewConstantsJson {
  method: "POST"
  maxBodyBytes: number
  bodyReadTimeoutMs: number
  noStore: string
  methodNotAllowed: string
  invalidInputError: string
  missingBindingError: string
  bindingChangedError: string
  sourceError: string
}

export interface GitHubReviewPreviewInputJson {
  pullNumber: number
  reviewer: { kind: "user" | "team"; id: number }
  baseBranch: string
  requiredLabels: string[]
}

export interface GitHubReviewPreviewReplyPlanJson {
  kind: "text" | "json"
  status: number
  body: unknown
  allow: string
  cacheControl: string
}

export type GitHubReviewPreviewMethodGateJson =
  | { action: "proceed" }
  | { action: "respond"; reply: GitHubReviewPreviewReplyPlanJson }

export type GitHubReviewPreviewInputPlanJson =
  | { action: "proceed"; input: GitHubReviewPreviewInputJson }
  | { action: "respond"; reply: GitHubReviewPreviewReplyPlanJson }

export type GitHubReviewPreviewBindingPlanJson =
  | { action: "proceed"; repository: string; bindingID: string | null }
  | { action: "respond"; reply: GitHubReviewPreviewReplyPlanJson }
  | { action: "throw"; error: string }

export const githubReviewPreviewBackend = {
  githubReviewPreviewConstants(): GitHubReviewPreviewConstantsJson {
    return callJson({}, (p, l, o, ol) => wasm.github_review_preview_constants(p, l, o, ol))
  },
  githubReviewPreviewMethodGate(method: string): GitHubReviewPreviewMethodGateJson {
    return callJson({ method }, (p, l, o, ol) => wasm.github_review_preview_method_gate(p, l, o, ol))
  },
  githubReviewPreviewInputPlan(value: unknown): GitHubReviewPreviewInputPlanJson {
    return callJson({ value: value ?? null }, (p, l, o, ol) => wasm.github_review_preview_input_plan(p, l, o, ol))
  },
  githubReviewPreviewBindingPlan(
    binding: { repository?: unknown; bindingID?: unknown } | null | undefined,
  ): GitHubReviewPreviewBindingPlanJson {
    const url = binding?.repository
    const pathname = typeof url === "string" && URL.canParse(url) ? new URL(url).pathname : null
    return callJson({ binding: binding && { pathname, bindingID: binding.bindingID } }, wasm.github_review_preview_binding_plan)
  },
  githubReviewPreviewResultPlan(input: {
    input: GitHubReviewPreviewInputJson
    repository: string
    snapshot: unknown
    bindingID: string | null
    currentBinding: { bindingID?: unknown } | null | undefined
  }): GitHubReviewPreviewReplyPlanJson {
    return callJson({
      input: input.input,
      repository: input.repository,
      snapshot: input.snapshot,
      bindingID: input.bindingID,
      currentBinding: input.currentBinding ?? null,
    }, (p, l, o, ol) => wasm.github_review_preview_result_plan(p, l, o, ol))
  },
  githubReviewPreviewSourceErrorReply(): GitHubReviewPreviewReplyPlanJson {
    return callJson({}, (p, l, o, ol) => wasm.github_review_preview_source_error_reply(p, l, o, ol))
  },
}
