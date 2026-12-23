import { backend } from "./blood/backend"
import {
  WorkspacePublicationError, type PullRequest,
} from "./workspace-publication-contract"

/**
 * Durable review evidence bound to one publication revision.
 *
 * The record is composed once from server-retained checks at the exact
 * commit and tree, then delivered to the pull request as one marked comment.
 * Retries resend the same body, so a lost write updates one record instead
 * of forking evidence. A later head keeps its own record; this evidence
 * never claims results for a different revision. Decisions and formatting
 * run in blood/backend/workspace_review_evidence.blood.
 */

export type ReviewEvidenceDelivery = "pending" | "delivered" | "failed"
export type ReviewEvidenceCheckStatus = "requested" | "exported" | "queued" | "claimed" | "completed"
export type ReviewEvidenceCheckOutcome =
  "passed" | "failed" | "timeout" | "oom" | "collector_error" | "not_run" | "cleanup_unknown"
export type ReviewEvidenceCleanup = "confirmed" | "reconciled" | "unconfirmed"

export interface ReviewEvidenceCheck {
  requestID: string
  argv: string[]
  status: ReviewEvidenceCheckStatus
  outcome: ReviewEvidenceCheckOutcome | null
  exitCode: number | null
  finishedAt: number | null
  provenance: string | null
  cleanup: ReviewEvidenceCleanup | null
}

export interface ReviewEvidenceRecord {
  schemaVersion: 1
  requestID: string
  repository: string
  branch: string
  baseBranch: string
  base: string
  commit: string
  tree: string
  pullRequest: PullRequest
  publishedAt: number
  checksState: "available" | "unavailable"
  checks: ReviewEvidenceCheck[]
  delivery: ReviewEvidenceDelivery
  commentID: number | null
  commentURL: string | null
  attempts: number
  updatedAt: number
}

export interface ReviewEvidenceSummary {
  state: ReviewEvidenceDelivery
  commit: string
  tree: string
  commentURL: string | null
}

export interface ReviewEvidenceComposition {
  requestID: string
  repository: string
  branch: string
  baseBranch: string
  base: string
  commit: string
  tree: string
  pullRequest: PullRequest
  publishedAt: number
  checksState: "available" | "unavailable"
  checks: ReviewEvidenceCheck[]
  now: number
}

function unwrap<T>(result: { ok: boolean; error: string; value: T }): T {
  if (!result.ok) throw new WorkspacePublicationError("INVALID_PUBLICATION", result.error)
  return result.value
}

/** One comment per publication revision; a retry finds and updates this record. */
export function reviewEvidenceMarker(requestID: string, commit: string): string {
  return unwrap(backend.reviewEvidenceMarker({ requestID, commit }))
}

export function parseReviewEvidenceRecord(value: unknown): ReviewEvidenceRecord {
  return unwrap(backend.parseReviewEvidenceRecord<ReviewEvidenceRecord>(value))
}

/** Compose the pending record once; parsing it keeps one validation path. */
export function composeReviewEvidence(input: ReviewEvidenceComposition): ReviewEvidenceRecord {
  return unwrap(backend.composeReviewEvidence<ReviewEvidenceRecord>(input))
}

export function summarizeReviewEvidence(record: ReviewEvidenceRecord): ReviewEvidenceSummary {
  return unwrap(backend.summarizeReviewEvidence<ReviewEvidenceSummary>(record))
}

/** Render the pull-request comment body for one bound revision. */
export function formatReviewEvidenceComment(record: ReviewEvidenceRecord): string {
  return unwrap(backend.formatReviewEvidenceComment(record))
}
