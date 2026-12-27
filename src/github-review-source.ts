import { readBoundedJsonResponse } from "./http-json"
import { githubReviewSourceBackend as backend } from "./blood/api-github-review-source"
import type {
  GitHubReviewSourceDiffJson,
  GitHubReviewSourcePatchJson,
  GitHubReviewSourceSnapshotJson,
} from "./blood/api-github-review-source.js"

const SOURCE = backend.githubReviewSourceConstants()

/** Safe, read-only GitHub pull request snapshot used by review triggers. */
export class GitHubReviewSourceError extends Error {
  constructor() {
    super(SOURCE.errorMessage)
    this.name = SOURCE.errorName
  }
}

export interface GitHubReviewSnapshot extends GitHubReviewSourceSnapshotJson {}

export type GithubFetch = (url: string, init: RequestInit) => Promise<Response>
type SnapshotInput = { repository: string; pullNumber: number; token?: string; fetcher?: GithubFetch }

function fail(): never { throw new GitHubReviewSourceError() }

function requestPlan(kind: "repository" | "snapshot" | "diff", input: unknown) {
  const plan = backend.githubReviewSourceRequestPlan(kind, input)
  if (!plan.ok) fail()
  return plan
}

async function readGitHubJSON(input: { fetcher?: GithubFetch }, plan: ReturnType<typeof requestPlan>): Promise<unknown> {
  const headers = new Headers({
    accept: plan.accept,
    "x-github-api-version": plan.apiVersion,
    "user-agent": plan.userAgent,
  })
  if (plan.authorization !== null) headers.set("authorization", plan.authorization)
  const response = await (input.fetcher ?? fetch)(plan.url, {
    method: plan.method,
    headers,
    signal: AbortSignal.timeout(plan.timeoutMs),
    redirect: plan.redirect,
  })
  if (!backend.githubReviewSourceResponseGate(response.status, response.headers.has("location"))) {
    void response.body?.cancel().catch(() => {})
    return fail()
  }
  return readBoundedJsonResponse(response, plan.maxResponseBytes, plan.timeoutMs)
}

/** Verify canonical repository identity through GitHub's fixed REST endpoint. */
export async function readGitHubReviewRepository(input: { repository: string; token?: string; fetcher?: GithubFetch }): Promise<{ repository: string; repositoryID: number }> {
  const plan = requestPlan("repository", input)
  try {
    const value = await readGitHubJSON(input, plan)
    const parsed = backend.githubReviewSourceParseRepository(value, input)
    if (!parsed.ok || parsed.value === null) fail()
    return parsed.value
  } catch { return fail() }
}

/** Read one PR from the canonical GitHub REST endpoint with redirects disabled. */
export async function readGitHubReviewSnapshot(input: SnapshotInput): Promise<GitHubReviewSnapshot> {
  const plan = requestPlan("snapshot", input)
  try {
    const value = await readGitHubJSON(input, plan)
    const parsed = backend.githubReviewSourceParseSnapshot(value, input)
    if (!parsed.ok || parsed.value === null) fail()
    return parsed.value
  } catch { return fail() }
}

export interface GitHubReviewPatch extends GitHubReviewSourcePatchJson {}

/** Immutable, read-only textual diff between two verified commits. */
export interface GitHubReviewDiff extends Omit<GitHubReviewSourceDiffJson, "files"> {
  files: GitHubReviewPatch[]
}

export type GitHubReviewDiffInput = { repository: string; baseSHA: string; headSHA: string; token?: string; fetcher?: GithubFetch }

/** Read an unpaginated compare response and bind it to both requested commit SHAs. */
export async function readGitHubReviewDiff(input: GitHubReviewDiffInput): Promise<GitHubReviewDiff> {
  const plan = requestPlan("diff", input)
  try {
    const value = await readGitHubJSON(input, plan)
    const parsed = backend.githubReviewSourceParseComparison(value, input)
    if (!parsed.ok || parsed.value === null) fail()
    return parsed.value
  } catch { return fail() }
}
