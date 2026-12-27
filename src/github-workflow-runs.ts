import { readBoundedJsonResponse } from "./http-json"
import { readGitHubReviewRepository, type GithubFetch } from "./github-review-source"
import type { WorkspaceGitHubCIRun } from "./workspace-github-ci"
import { githubWorkflowRunsBackend } from "./blood/api-github-workflow-runs"
import { githubReviewSourceBackend } from "./blood/api-github-review-source"
import type { GitHubWorkflowRunsRequestPlanJson } from "./blood/api-github-workflow-runs"

const CONSTANTS = githubWorkflowRunsBackend.githubWorkflowRunsConstants()

export class GitHubWorkflowRunsError extends Error {
  constructor(readonly code: "invalid_input" | "unavailable" | "invalid_response") {
    super(CONSTANTS.errorMessage)
    this.name = CONSTANTS.errorName
  }
}

function fail(code: GitHubWorkflowRunsError["code"]): never { throw new GitHubWorkflowRunsError(code) }

type WorkflowRunsPlan = Extract<GitHubWorkflowRunsRequestPlanJson, { ok: true }>

function requestHeaders(plan: WorkflowRunsPlan): Headers {
  const headers = new Headers({ accept: plan.accept, "x-github-api-version": plan.apiVersion, "user-agent": plan.userAgent })
  if (plan.authorization !== null) headers.set("authorization", plan.authorization)
  return headers
}

function requestInit(plan: WorkflowRunsPlan): RequestInit {
  return { method: plan.method, headers: requestHeaders(plan), signal: AbortSignal.timeout(plan.timeoutMs), redirect: plan.redirect }
}

async function readJSON(plan: WorkflowRunsPlan, input: { fetcher?: GithubFetch }): Promise<unknown> {
  const response = await (input.fetcher ?? fetch)(plan.url, requestInit(plan))
  if (!githubReviewSourceBackend.githubReviewSourceResponseGate(response.status, response.headers.has("location"))) {
    void response.body?.cancel().catch(() => {})
    return fail("unavailable")
  }
  try { return await readBoundedJsonResponse(response, plan.maxResponseBytes, plan.timeoutMs) }
  catch { return fail("unavailable") }
}

async function readRuns(
  input: { repository: string; commit: string; token?: string; fetcher?: GithubFetch },
  plan: WorkflowRunsPlan,
) {
  const repository = await readGitHubReviewRepository({ repository: plan.slug, token: input.token, fetcher: input.fetcher })
  if (!githubWorkflowRunsBackend.githubWorkflowRunsRepositoryGate({
    repository: repository.repository, repositoryID: repository.repositoryID, slug: plan.slug,
  })) return fail("invalid_response")
  const value = await readJSON(plan, input)
  const result = githubWorkflowRunsBackend.githubWorkflowRunsResult({
    value, repositoryID: repository.repositoryID, slug: plan.slug, commit: input.commit,
  })
  if (!result.ok || result.value === null) return fail("invalid_response")
  const parsed: { repositoryID: number; runs: WorkspaceGitHubCIRun[]; truncated: boolean } = result.value
  return parsed
}

/** Read only push workflow runs for the exact bound repository and commit. */
export async function readGitHubWorkflowRuns(input: {
  repository: string; commit: string; token?: string; fetcher?: GithubFetch
}): Promise<{ repositoryID: number; runs: WorkspaceGitHubCIRun[]; truncated: boolean }> {
  let plan: WorkflowRunsPlan
  try {
    const planned = githubWorkflowRunsBackend.githubWorkflowRunsRequestPlan(input)
    if (!planned.ok) return fail("invalid_input")
    plan = planned
  } catch (error) {
    if (error instanceof GitHubWorkflowRunsError) throw error
    return fail("invalid_input")
  }
  try {
    return await readRuns(input, plan)
  } catch (error) {
    if (error instanceof GitHubWorkflowRunsError) throw error
    return fail("unavailable")
  }
}
