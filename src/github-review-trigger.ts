/** Pure parsing and matching for GitHub pull request review-request events. */

export type GitHubReviewer = { kind: "user" | "team"; id: number }

export type GitHubReviewRule = {
  repository: string
  repositoryID: number
  reviewer: GitHubReviewer
  baseBranch: string
  labels: readonly string[]
}

export type GitHubReviewEvent = {
  repository: string
  repositoryID: number
  pullNumber: number
  baseBranch: string
  baseRepositoryID: number
  headSHA: string
  draft: boolean
  labels: readonly string[]
  state: "open" | "closed"
  reviewer: GitHubReviewer
}

export type GitHubReviewState = Pick<GitHubReviewEvent,
  "repository" | "repositoryID" | "pullNumber" | "headSHA" | "baseBranch" | "draft" | "state" | "labels"
>

export type GitHubReviewMatchReason =
  | "matched"
  | "wrong-repository"
  | "wrong-reviewer"
  | "wrong-pull-request"
  | "wrong-base-branch"
  | "draft"
  | "closed"
  | "missing-labels"
  | "superseded"

export type GitHubReviewMatch = { matched: true; reason: "matched" } | {
  matched: false
  reason: Exclude<GitHubReviewMatchReason, "matched">
  missingLabels?: string[]
}

export const GITHUB_REVIEW_MATCH_REASONS = [
  "matched",
  "wrong-repository",
  "wrong-reviewer",
  "wrong-pull-request",
  "wrong-base-branch",
  "draft",
  "closed",
  "missing-labels",
  "superseded",
] as const satisfies readonly GitHubReviewMatchReason[]

export type ParseGitHubReviewEventResult =
  | { ok: true; event: GitHubReviewEvent }
  | { ok: false; reason: "invalid-payload" | "invalid-sha" | "repository-mismatch" }

const MAX_REPOSITORY_NAME = 256
const MAX_BRANCH_NAME = 255
const MAX_LABELS = 100
const MAX_LABEL_NAME = 100
const object = (value: unknown): Record<string, unknown> | null =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null

function isID(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0
}

function repositoryName(value: unknown): string | null {
  if (typeof value !== "string" || value.length > MAX_REPOSITORY_NAME) return null
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(value)) return null
  return value.toLowerCase()
}

function branchName(value: unknown): string | null {
  if (typeof value !== "string" || value.length < 1 || value.length > MAX_BRANCH_NAME) return null
  return value
}

function validSHA(value: unknown): value is string {
  return typeof value === "string" && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(value)
}

type ParsedRepository = { repository: string; repositoryID: number; baseRepositoryID: number }

function parseRepositoryIDs(repo: Record<string, unknown> | null, baseRepo: Record<string, unknown> | null): [number, number] | null {
  if (!repo || !baseRepo) return null
  const repositoryID = repo.id
  const baseRepositoryID = baseRepo.id
  if (!isID(repositoryID) || !isID(baseRepositoryID)) return null
  if (repositoryID !== baseRepositoryID) return null
  return [repositoryID, baseRepositoryID]
}

function baseRepositoryMatches(baseRepo: Record<string, unknown>, repository: string): boolean {
  if (!Object.hasOwn(baseRepo, "full_name")) return true
  const baseName = repositoryName(baseRepo.full_name)
  return baseName === repository
}

function parseRepository(repositoryValue: unknown, baseRepositoryValue: unknown): ParsedRepository | null {
  const repo = object(repositoryValue)
  const baseRepo = object(baseRepositoryValue)
  const ids = parseRepositoryIDs(repo, baseRepo)
  if (!ids || !repo || !baseRepo) return null
  const repository = repositoryName(repo.full_name)
  if (!repository || !baseRepositoryMatches(baseRepo, repository)) return null
  return { repository, repositoryID: ids[0], baseRepositoryID: ids[1] }
}

type ParsedPullRequest = Pick<GitHubReviewEvent,
  "pullNumber" | "baseBranch" | "headSHA" | "draft" | "labels" | "state"
>

function parseLabels(value: unknown): readonly string[] | null {
  if (!Array.isArray(value) || value.length > MAX_LABELS) return null
  const labels: string[] = []
  for (const raw of value) {
    const name = object(raw)?.name
    if (typeof name !== "string" || name.length < 1 || name.length > MAX_LABEL_NAME) return null
    labels.push(name)
  }
  return labels
}

function parsePullNumber(value: unknown): number | null {
  if (typeof value !== "number") return null
  if (!Number.isSafeInteger(value)) return null
  if (value < 1) return null
  return value
}

function parsePRContent(pr: Record<string, unknown>, pullNumberValue: unknown): ParsedPullRequest | null {
  const base = object(pr.base)
  const head = object(pr.head)
  const pullNumber = parsePullNumber(pullNumberValue)
  const baseBranch = branchName(base?.ref)
  const headSHA = head?.sha
  const draft = pr.draft
  const state = pr.state
  const labels = parseLabels(pr.labels)
  if (pullNumber === null) return null
  if (!baseBranch) return null
  if (!validSHA(headSHA)) return null
  if (typeof draft !== "boolean") return null
  if (state !== "open" && state !== "closed") return null
  if (!labels) return null
  return { pullNumber, baseBranch, headSHA: headSHA.toLowerCase(), draft, labels, state }
}

function parsePullRequest(root: Record<string, unknown>): ParsedPullRequest | null {
  const pr = object(root.pull_request)
  if (!pr) return null
  return parsePRContent(pr, root.number)
}

function parseReviewer(root: Record<string, unknown>): GitHubReviewer | null {
  const hasUser = Object.hasOwn(root, "requested_reviewer")
  const hasTeam = Object.hasOwn(root, "requested_team")
  if (hasUser === hasTeam) return null
  const user = object(root.requested_reviewer)
  const team = object(root.requested_team)
  if (hasUser && user && isID(user.id)) return { kind: "user", id: user.id }
  if (hasTeam && team && isID(team.id)) return { kind: "team", id: team.id }
  return null
}

/** Accepts decoded JSON only. Integration must verify the signature over raw bytes first. */
export function parseGitHubReviewEvent(payload: unknown): ParseGitHubReviewEventResult {
  const root = object(payload)
  if (root?.action !== "review_requested") return { ok: false, reason: "invalid-payload" }
  const pullRequestObject = object(root.pull_request)
  const baseObject = object(pullRequestObject?.base)
  const repository = parseRepository(root.repository, object(baseObject?.repo))
  if (!repository) return { ok: false, reason: "repository-mismatch" }
  const pullRequest = parsePullRequest(root)
  if (!pullRequest) return invalidPullRequestResult(root)
  const reviewer = parseReviewer(root)
  if (!reviewer) return { ok: false, reason: "invalid-payload" }
  return {
    ok: true,
    event: {
      ...repository,
      ...pullRequest,
      reviewer,
    },
  }
}

function invalidPullRequestResult(root: Record<string, unknown>): ParseGitHubReviewEventResult {
  const pr = object(root.pull_request)
  const head = object(pr?.head)
  return validSHA(head?.sha)
    ? { ok: false, reason: "invalid-payload" }
    : { ok: false, reason: "invalid-sha" }
}

/** Match current PR state and whether the configured reviewer/team is still requested. */
export function matchGitHubReviewState(
  rule: GitHubReviewRule,
  state: GitHubReviewState,
  requested: boolean,
): GitHubReviewMatch {
  if (rule.repositoryID !== state.repositoryID || rule.repository.toLowerCase() !== state.repository.toLowerCase()) {
    return { matched: false, reason: "wrong-repository" }
  }
  if (!requested) return { matched: false, reason: "wrong-reviewer" }
  if (rule.baseBranch !== state.baseBranch) return { matched: false, reason: "wrong-base-branch" }
  if (state.draft) return { matched: false, reason: "draft" }
  if (state.state === "closed") return { matched: false, reason: "closed" }
  const labels = new Set(state.labels)
  const missingLabels = rule.labels.filter(label => !labels.has(label))
  if (missingLabels.length) return { matched: false, reason: "missing-labels", missingLabels }
  return { matched: true, reason: "matched" }
}

export function matchGitHubReview(rule: GitHubReviewRule, event: GitHubReviewEvent): GitHubReviewMatch {
  const requested = rule.reviewer.kind === event.reviewer.kind && rule.reviewer.id === event.reviewer.id
  return matchGitHubReviewState(rule, event, requested)
}

export function revalidateGitHubReview(
  rule: GitHubReviewRule,
  event: GitHubReviewEvent,
  currentState: GitHubReviewState,
  requested: boolean,
): GitHubReviewMatch {
  if (currentState.repositoryID !== event.repositoryID || currentState.repository !== event.repository) {
    return { matched: false, reason: "wrong-repository" }
  }
  if (currentState.pullNumber !== event.pullNumber) return { matched: false, reason: "wrong-pull-request" }
  if (currentState.headSHA !== event.headSHA) return { matched: false, reason: "superseded" }
  return matchGitHubReviewState(rule, currentState, requested)
}

/** Stable identity for one rule/repository/PR head, independent of delivery ID. */
export function githubReviewOccurrenceIdentity(
  ruleID: string,
  repositoryID: number,
  pullNumber: number,
  headSHA: string,
): string {
  if (!ruleID || !isID(repositoryID) || !Number.isSafeInteger(pullNumber) || pullNumber < 1 || !validSHA(headSHA)) {
    throw new TypeError("Invalid GitHub review occurrence identity fields")
  }
  return JSON.stringify(["github-review", ruleID, repositoryID, pullNumber, headSHA.toLowerCase()])
}

/** Verify GitHub's X-Hub-Signature-256 value over the exact raw request bytes. */
export async function verifyGitHubReviewSignature(
  body: Uint8Array,
  signature: string | null,
  secret: string,
): Promise<boolean> {
  if (signature === null || !/^sha256=(?:[0-9a-f]{2}){32}$/.test(signature) || !secret) return false
  const supplied = new Uint8Array(32)
  for (let index = 0; index < supplied.length; index++) {
    supplied[index] = Number.parseInt(signature.slice(7 + index * 2, 9 + index * 2), 16)
  }
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["verify"],
  )
  return crypto.subtle.verify("HMAC", key, supplied, new Uint8Array(body))
}
