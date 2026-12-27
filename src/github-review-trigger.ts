/** Pure parsing and matching for GitHub pull request review-request events. */

import { baseBackend as backend } from "./blood/api-base"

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


type NonMatchReviewReason = Exclude<GitHubReviewMatchReason, "matched">

const NON_MATCH_REASONS: Record<string, NonMatchReviewReason> = {
  "wrong-repository": "wrong-repository",
  "wrong-reviewer": "wrong-reviewer",
  "wrong-pull-request": "wrong-pull-request",
  "wrong-base-branch": "wrong-base-branch",
  "draft": "draft",
  "closed": "closed",
  "missing-labels": "missing-labels",
  "superseded": "superseded",
}

function nonMatchReason(reason: string): NonMatchReviewReason {
  const mapped = NON_MATCH_REASONS[reason]
  if (!mapped) throw new Error(`Unexpected GitHub review match reason: ${reason}`)
  return mapped
}

function projectMatch(result: { matched: boolean; reason: string; missingLabels: string[] | null }): GitHubReviewMatch {
  if (result.matched) return { matched: true, reason: "matched" }
  const reason = nonMatchReason(result.reason)
  if (result.missingLabels !== null) return { matched: false, reason, missingLabels: result.missingLabels }
  return { matched: false, reason }
}

/** Accepts decoded JSON only. Integration must verify the signature over raw bytes first. */
export function parseGitHubReviewEvent(payload: unknown): ParseGitHubReviewEventResult {
  const result = backend.parseGitHubReviewEvent(payload)
  if (result.ok) {
    return {
      ok: true,
      event: {
        repository: result.event.repository,
        repositoryID: result.event.repositoryID,
        pullNumber: result.event.pullNumber,
        baseBranch: result.event.baseBranch,
        baseRepositoryID: result.event.baseRepositoryID,
        headSHA: result.event.headSHA,
        draft: result.event.draft,
        labels: result.event.labels,
        state: result.event.state === "closed" ? "closed" : "open",
        reviewer: {
          kind: result.event.reviewer.kind === "team" ? "team" : "user",
          id: result.event.reviewer.id,
        },
      },
    }
  }
  const reason = result.reason === "invalid-sha" || result.reason === "repository-mismatch"
    ? result.reason
    : "invalid-payload"
  return { ok: false, reason }
}

/** Match current PR state and whether the configured reviewer/team is still requested. */
export function matchGitHubReviewState(
  rule: GitHubReviewRule,
  state: GitHubReviewState,
  requested: boolean,
): GitHubReviewMatch {
  return projectMatch(backend.matchGitHubReviewState(rule, state, requested))
}

export function matchGitHubReview(rule: GitHubReviewRule, event: GitHubReviewEvent): GitHubReviewMatch {
  return projectMatch(backend.matchGitHubReview(rule, event))
}

export function revalidateGitHubReview(
  rule: GitHubReviewRule,
  event: GitHubReviewEvent,
  currentState: GitHubReviewState,
  requested: boolean,
): GitHubReviewMatch {
  return projectMatch(backend.revalidateGitHubReview(rule, event, currentState, requested))
}

/** Stable identity for one rule/repository/PR head, independent of delivery ID. */
export function githubReviewOccurrenceIdentity(
  ruleID: string,
  repositoryID: number,
  pullNumber: number,
  headSHA: string,
): string {
  const identity = backend.githubReviewOccurrenceIdentity(ruleID, repositoryID, pullNumber, headSHA)
  if (identity === undefined) throw new TypeError("Invalid GitHub review occurrence identity fields")
  return identity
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
