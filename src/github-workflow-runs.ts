import { readBoundedJsonResponse } from "./http-json"
import { readGitHubReviewRepository, type GithubFetch } from "./github-review-source"
import { workspaceGitHubCIRunSchema, workspaceGitHubCIRunURL, WORKSPACE_GITHUB_CI_RUN_LIMIT, type WorkspaceGitHubCIRun } from "./workspace-github-ci"

const MAX_RESPONSE_BYTES = 1024 * 1024
const REQUEST_TIMEOUT_MS = 15_000
const PAGE_SIZE = WORKSPACE_GITHUB_CI_RUN_LIMIT
const SHA = /^[a-f0-9]{40}$/
export class GitHubWorkflowRunsError extends Error {
  constructor(readonly code: "invalid_input" | "unavailable" | "invalid_response") {
    super("GitHub Actions workflow runs are unavailable or invalid.")
    this.name = "GitHubWorkflowRunsError"
  }
}

function fail(code: GitHubWorkflowRunsError["code"]): never { throw new GitHubWorkflowRunsError(code) }

function repositorySlug(value: string): string {
  const match = /^https:\/\/github\.com\/([a-z0-9](?:[a-z0-9-]{0,37}[a-z0-9])?)\/([a-z0-9_.-]{1,100})$/.exec(value)
  const owner = match?.[1], repo = match?.[2]
  if (!owner || !repo || owner.includes("--") || repo === "." || repo === ".." || repo.endsWith(".") || repo.endsWith(".git")) fail("invalid_input")
  return `${owner}/${repo}`
}

function object(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}
function positiveInteger(value: unknown): value is number { return typeof value === "number" && Number.isSafeInteger(value) && value > 0 }
function normalizedFullName(value: unknown, slug: string): boolean { return typeof value === "string" && value.toLowerCase() === slug }

function repositoryMatches(value: unknown, repositoryID: number, slug: string): boolean {
  const repository = object(value)
  return repository?.id === repositoryID && normalizedFullName(repository.full_name, slug)
}

function runSourceMatches(run: Record<string, unknown>, repositoryID: number, slug: string, commit: string): boolean {
  return run.event === "push" && run.head_sha === commit && repositoryMatches(run.repository, repositoryID, slug) &&
    repositoryMatches(run.head_repository, repositoryID, slug) && Array.isArray(run.pull_requests) && run.pull_requests.length === 0
}

function parseUpdatedAt(value: unknown): number | undefined {
  if (typeof value !== "string" || value.length > 64 || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(value)) return undefined
  const time = Date.parse(value)
  return Number.isFinite(time) ? time : undefined
}

function parseRun(value: unknown, repositoryID: number, slug: string, commit: string): WorkspaceGitHubCIRun | undefined {
  const run = object(value)
  if (!run || !runSourceMatches(run, repositoryID, slug, commit)) return undefined
  const { id: runID, run_attempt: attempt, workflow_id: workflowID, name, status, conclusion, updated_at } = run
  if (!positiveInteger(runID) || !positiveInteger(attempt)) return undefined
  const parsed = workspaceGitHubCIRunSchema.safeParse({ runID, attempt, workflowID, name, status, conclusion,
    updatedAt: parseUpdatedAt(updated_at), url: workspaceGitHubCIRunURL(`https://github.com/${slug}`, { runID, attempt }) })
  return parsed.success ? parsed.data : undefined
}

async function readJSON(url: string, input: { token?: string; fetcher?: GithubFetch }): Promise<unknown> {
  const headers = new Headers({ accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28", "user-agent": "aboiteau" })
  if (input.token !== undefined) headers.set("authorization", `Bearer ${input.token}`)
  const response = await (input.fetcher ?? fetch)(url, { method: "GET", headers, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS), redirect: "manual" })
  if (response.status !== 200 || response.headers.has("location")) {
    void response.body?.cancel().catch(() => {})
    return fail("unavailable")
  }
  try { return await readBoundedJsonResponse(response, MAX_RESPONSE_BYTES, REQUEST_TIMEOUT_MS) }
  catch { return fail("unavailable") }
}

/** Read only push workflow runs for the exact bound repository and commit. */
export async function readGitHubWorkflowRuns(input: {
  repository: string; commit: string; token?: string; fetcher?: GithubFetch
}): Promise<{ repositoryID: number; runs: WorkspaceGitHubCIRun[]; truncated: boolean }> {
  let slug: string
  try { slug = validateInput(input) } catch { return fail("invalid_input") }
  try {
    return await readRuns(input, slug)
  } catch (error) {
    if (error instanceof GitHubWorkflowRunsError) throw error
    return fail("unavailable")
  }
}

function validateInput(input: { repository: string; commit: string; token?: string; fetcher?: GithubFetch }): string {
  if (!input || typeof input !== "object" || typeof input.repository !== "string" || typeof input.commit !== "string" || !SHA.test(input.commit) ||
    (input.token !== undefined && (typeof input.token !== "string" || input.token.length === 0))) fail("invalid_input")
  return repositorySlug(input.repository)
}

async function readRuns(input: { repository: string; commit: string; token?: string; fetcher?: GithubFetch }, slug: string) {
  const repository = await readGitHubReviewRepository({ repository: slug, token: input.token, fetcher: input.fetcher })
  if (repository.repository !== slug || !positiveInteger(repository.repositoryID)) return fail("invalid_response")
  const endpoint = `https://api.github.com/repos/${slug}/actions/runs?head_sha=${input.commit}&event=push&per_page=${PAGE_SIZE}&exclude_pull_requests=true`
  return resultFor(await readJSON(endpoint, input), repository.repositoryID, slug, input.commit)
}

function workflowRunPage(value: unknown): { total: number; providerRows: unknown[] } {
  const payload = object(value), total = payload?.total_count, providerRows = payload?.workflow_runs
  if (typeof total !== "number" || !Number.isSafeInteger(total) || total < 0 || !Array.isArray(providerRows) || providerRows.length > PAGE_SIZE || providerRows.length > total) {
    return fail("invalid_response")
  }
  return { total, providerRows }
}

function resultFor(value: unknown, repositoryID: number, slug: string, commit: string) {
  const { total, providerRows } = workflowRunPage(value)
  const runs = providerRows.map(run => parseRun(run, repositoryID, slug, commit)).filter((run): run is WorkspaceGitHubCIRun => run !== undefined)
  if (total === 0) return { repositoryID, runs: [], truncated: false }
  if (!runs.length || new Set(runs.map(run => run.runID)).size !== runs.length) return fail("invalid_response")
  return { repositoryID, runs, truncated: total > runs.length }
}
