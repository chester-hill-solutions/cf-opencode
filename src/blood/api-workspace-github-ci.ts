import { callJson, wasm } from "./runtime.js"

export interface WorkspaceGitHubCIHistoryJson {
  ok: boolean
  reason: string
  error: string
  history: unknown
}

export interface WorkspaceGitHubCIReviewJson {
  current: "unverified" | "observed" | "unknown"
  observations: unknown[]
}

export interface WorkspaceGitHubCILatestRunJson {
  run: unknown
}

export interface WorkspaceGitHubCIUpdatedHistoryJson {
  observations: unknown[]
}

export interface WorkspaceGitHubCIRefreshPlanJson {
  action: "respond_text" | "respond_json" | "observe"
  status: number
  message: string
  error: string
  allow: string
  cacheControl: string
}

export interface WorkspaceGitHubCIErrorPlanJson {
  status: number
  error: string
  cacheControl: string
}

export interface WorkspaceGitHubCICommitPlanJson {
  action: "commit" | "unavailable"
  current: string
  observations: unknown[]
}

export const workspaceGitHubCIBackend = {
  workspaceGitHubCIHistory(input: unknown): WorkspaceGitHubCIHistoryJson {
    return callJson(input, (p, l, o, ol) => wasm.workspace_github_ci_history(p, l, o, ol))
  },
  workspaceGitHubCIReview(input: unknown): WorkspaceGitHubCIReviewJson {
    return callJson(input, (p, l, o, ol) => wasm.workspace_github_ci_review(p, l, o, ol))
  },
  workspaceGitHubCILatestRun(input: unknown): WorkspaceGitHubCILatestRunJson {
    return callJson(input, (p, l, o, ol) => wasm.workspace_github_ci_latest_run(p, l, o, ol))
  },
  workspaceGitHubCIUpdatedHistory(input: unknown): WorkspaceGitHubCIUpdatedHistoryJson {
    return callJson(input, (p, l, o, ol) => wasm.workspace_github_ci_updated_history(p, l, o, ol))
  },
  workspaceGitHubCIRefreshPlan(input: unknown): WorkspaceGitHubCIRefreshPlanJson {
    return callJson(input, (p, l, o, ol) => wasm.workspace_github_ci_refresh_plan(p, l, o, ol))
  },
  workspaceGitHubCIErrorPlan(input: unknown): WorkspaceGitHubCIErrorPlanJson {
    return callJson(input, (p, l, o, ol) => wasm.workspace_github_ci_error_plan(p, l, o, ol))
  },
  workspaceGitHubCICommitPlan(input: unknown): WorkspaceGitHubCICommitPlanJson {
    return callJson(input, (p, l, o, ol) => wasm.workspace_github_ci_commit_plan(p, l, o, ol))
  },
}
