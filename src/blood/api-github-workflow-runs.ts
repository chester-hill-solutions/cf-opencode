import { bearerFacts } from "./device-credentials.js"
import { callFlag } from "./stored-json.js"
import { callJson, wasm } from "./runtime.js"

export interface GitHubWorkflowRunsConstantsJson {
  errorName: string
  errorMessage: string
  maxResponseBytes: number
  requestTimeoutMs: number
  pageSize: number
  apiOrigin: string
  accept: string
  apiVersion: string
  userAgent: string
}

export type GitHubWorkflowRunsRequestPlanJson =
  | { ok: false }
  | {
    ok: true
    slug: string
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

export interface GitHubWorkflowRunsRunJson {
  runID: number
  attempt: number
  workflowID: number
  name: string
  status: "queued" | "in_progress" | "completed" | "requested" | "waiting" | "pending"
  conclusion: "success" | "failure" | "cancelled" | "timed_out" | "action_required" | "neutral" | "skipped" | "stale" | "startup_failure" | null
  updatedAt: number
  url: string
}

export interface GitHubWorkflowRunsResultJson {
  repositoryID: number
  runs: GitHubWorkflowRunsRunJson[]
  truncated: boolean
}

export interface GitHubWorkflowRunsResultEnvelopeJson {
  ok: boolean
  value: GitHubWorkflowRunsResultJson | null
}

export const githubWorkflowRunsBackend = {
  githubWorkflowRunsConstants(): GitHubWorkflowRunsConstantsJson {
    return callJson({}, (p, l, o, ol) => wasm.github_workflow_runs_constants(p, l, o, ol))
  },
  githubWorkflowRunsRequestPlan(input: unknown): GitHubWorkflowRunsRequestPlanJson {
    const { facts, restore } = bearerFacts({ input: input ?? null }, "input")
    const plan = callJson<GitHubWorkflowRunsRequestPlanJson>(facts, wasm.github_workflow_runs_request_plan)
    if (plan.ok && plan.authorization !== null) plan.authorization = restore(plan.authorization)
    return plan
  },
  githubWorkflowRunsRepositoryGate(input: { repository: unknown; repositoryID: unknown; slug: string }): boolean {
    return callFlag({
      repository: input.repository ?? null,
      repositoryID: input.repositoryID ?? null,
      slug: input.slug,
    }, wasm.github_workflow_runs_repository_gate)
  },
  githubWorkflowRunsResult(input: {
    value: unknown; repositoryID: number; slug: string; commit: string
  }): GitHubWorkflowRunsResultEnvelopeJson {
    return callJson({
      value: input.value ?? null,
      repositoryID: input.repositoryID,
      slug: input.slug,
      commit: input.commit,
    }, (p, l, o, ol) => wasm.github_workflow_runs_result(p, l, o, ol))
  },
}
