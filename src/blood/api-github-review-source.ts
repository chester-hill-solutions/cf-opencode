import { bearerFacts } from "./device-credentials.js"
import { callJson, wasm } from "./runtime.js"
import { callFlag } from "./stored-json.js"

export interface GitHubReviewSourceConstantsJson {
  errorName: string
  errorMessage: string
  maxResponseBytes: number
  maxDiffBytes: number
  requestTimeoutMs: number
  maxFiles: number
  apiOrigin: string
  accept: string
  apiVersion: string
  userAgent: string
}

export type GitHubReviewSourceRequestPlanJson =
  | { ok: false }
  | {
    ok: true
    url: string
    method: "GET"
    accept: string
    apiVersion: string
    userAgent: string
    authorization: string | null
    redirect: "manual"
    timeoutMs: number
    maxResponseBytes: number
  }

export interface GitHubReviewSourceHunkRangeJson {
  ok: boolean
  oldLines: number
  newLines: number
}

export interface GitHubReviewSourceRepositoryJson {
  repository: string
  repositoryID: number
}

export interface GitHubReviewSourceSnapshotJson {
  repository: string
  repositoryID: number
  pullNumber: number
  headSHA: string
  baseSHA: string
  baseBranch: string
  draft: boolean
  state: "open" | "closed"
  labels: string[]
  requestedUsers: number[]
  requestedTeams: number[]
}

export interface GitHubReviewSourcePatchJson {
  path: string
  previousPath?: string
  status: "added" | "removed" | "modified" | "renamed" | "copied" | "changed" | "unchanged"
  patch: string
  additions: number
  deletions: number
}

export interface GitHubReviewSourceDiffJson {
  repository: string
  baseSHA: string
  mergeBaseSHA: string
  headSHA: string
  treeSHA: string
  files: GitHubReviewSourcePatchJson[]
}

export interface GitHubReviewSourceParseResultJson<T> {
  ok: boolean
  value: T | null
}

// Serialize the potentially large response only once. JSON reads it before
// the request, including any getters and toJSON methods.
function sourceResponse(value: unknown, input: unknown) {
  return {
    value: value ?? null,
    get input() { return bearerFacts({ input: input ?? null }, "input").facts.input },
  }
}

export const githubReviewSourceBackend = {
  githubReviewSourceConstants(): GitHubReviewSourceConstantsJson {
    return callJson({}, (p, l, o, ol) => wasm.github_review_source_constants(p, l, o, ol))
  },
  githubReviewSourceValidRepository(repository: unknown): boolean {
    return callFlag({ repository: repository ?? null }, wasm.github_review_source_valid_repository)
  },
  githubReviewSourceValidSnapshotInput(input: unknown): boolean {
    return callFlag(bearerFacts({ input: input ?? null }, "input").facts, wasm.github_review_source_valid_snapshot_input)
  },
  githubReviewSourceValidDiffInput(input: unknown): boolean {
    return callFlag(bearerFacts({ input: input ?? null }, "input").facts, wasm.github_review_source_valid_diff_input)
  },
  githubReviewSourceHunkRange(header: unknown): GitHubReviewSourceHunkRangeJson {
    return callJson({ header: header ?? null }, (p, l, o, ol) => wasm.github_review_source_hunk_range(p, l, o, ol))
  },
  githubReviewSourceValidatePatch(patch: unknown, additions: unknown, deletions: unknown): boolean {
    return callFlag(
      { patch: patch ?? null, additions: additions ?? null, deletions: deletions ?? null },
      wasm.github_review_source_validate_patch,
    )
  },
  githubReviewSourceResponseGate(status: number, hasLocation: boolean): boolean {
    return callFlag({ status, hasLocation }, wasm.github_review_source_response_gate)
  },
  githubReviewSourceRequestPlan(kind: string, input: unknown): GitHubReviewSourceRequestPlanJson {
    const { facts, restore } = bearerFacts({ kind, input: input ?? null }, "input")
    const plan = callJson<GitHubReviewSourceRequestPlanJson>(facts, wasm.github_review_source_request_plan)
    if (plan.ok && plan.authorization !== null) plan.authorization = restore(plan.authorization)
    return plan
  },
  githubReviewSourceParseRepository(
    value: unknown,
    input: unknown,
  ): GitHubReviewSourceParseResultJson<GitHubReviewSourceRepositoryJson> {
    return callJson(sourceResponse(value, input), (p, l, o, ol) =>
      wasm.github_review_source_parse_repository(p, l, o, ol))
  },
  githubReviewSourceParseSnapshot(
    value: unknown,
    input: unknown,
  ): GitHubReviewSourceParseResultJson<GitHubReviewSourceSnapshotJson> {
    return callJson(sourceResponse(value, input), (p, l, o, ol) =>
      wasm.github_review_source_parse_snapshot(p, l, o, ol))
  },
  githubReviewSourceParseComparison(
    value: unknown,
    input: unknown,
  ): GitHubReviewSourceParseResultJson<GitHubReviewSourceDiffJson> {
    return callJson(sourceResponse(value, input), (p, l, o, ol) =>
      wasm.github_review_source_parse_comparison(p, l, o, ol))
  },
}
