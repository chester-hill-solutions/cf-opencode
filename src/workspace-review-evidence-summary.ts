import {
  invalidPublication as invalid, PUBLICATION_COMMIT as COMMIT, PUBLICATION_PULL_URL as PULL_URL,
  type PublicationFailureReason,
} from "./workspace-publication-fields"

export type ReviewEvidenceDelivery = "pending" | "delivered" | "failed"
export type ReviewEvidenceState = ReviewEvidenceDelivery | "disabled"
export type ReviewEvidenceFailureReason = PublicationFailureReason

export interface ReviewEvidenceSummary {
  state: ReviewEvidenceState
  commit: string
  tree: string
  commentURL: string | null
  reason?: ReviewEvidenceFailureReason
}

const STATES: readonly ReviewEvidenceState[] = ["pending", "delivered", "failed", "disabled"]
export const REVIEW_EVIDENCE_FAILURE_REASONS = ["permission_denied", "rate_limited", "unavailable", "invalid_reference", "unknown"] as const
const FAILURES: readonly ReviewEvidenceFailureReason[] = REVIEW_EVIDENCE_FAILURE_REASONS

export function enumValue<T extends string>(value: unknown, allowed: readonly T[]): T {
  if (typeof value !== "string" || !(allowed as readonly string[]).includes(value)) invalid()
  return value as T
}

type StringField = (value: unknown, pattern?: RegExp) => string

const SUMMARY_KEYS = ["state", "commit", "tree", "commentURL"]
const SUMMARY_OPTIONAL_KEYS = [...SUMMARY_KEYS, "reason"]

function summaryFields(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) invalid()
  const record = value as Record<string, unknown>
  if (Object.keys(record).some((key) => !SUMMARY_OPTIONAL_KEYS.includes(key))) invalid()
  for (const key of SUMMARY_KEYS) if (!Object.hasOwn(record, key)) invalid()
  return record
}

function summaryCommentURL(record: Record<string, unknown>, state: ReviewEvidenceState, stringField: StringField): string | null {
  if (state === "delivered") return stringField(record.commentURL, PULL_URL)
  if (record.commentURL !== null) invalid()
  return null
}

function summaryReason(record: Record<string, unknown>, state: ReviewEvidenceState): ReviewEvidenceFailureReason | undefined {
  if (!Object.hasOwn(record, "reason")) return undefined
  if (state !== "failed") invalid()
  return enumValue(record.reason, FAILURES)
}

export function readReviewEvidenceSummary(value: unknown, stringField: StringField): ReviewEvidenceSummary {
  const record = summaryFields(value)
  const state = enumValue(record.state, STATES)
  const commit = stringField(record.commit, COMMIT)
  const tree = stringField(record.tree, COMMIT)
  const commentURL = summaryCommentURL(record, state, stringField)
  const reason = summaryReason(record, state)
  return { state, commit, tree, commentURL, ...(reason ? { reason } : {}) }
}

export function reviewEvidenceFailureGuidance(reason: ReviewEvidenceFailureReason | null | undefined): string {
  switch (reason) {
    case "permission_denied":
      return "GitHub refused the evidence comment. Use a code and publish token with Issues: Read and write or Pull requests: Read and write for this repository, then retry."
    case "rate_limited":
      return "GitHub rate limit reached. Wait before retrying the review evidence."
    case "unavailable":
      return "GitHub was unavailable or timed out. Retry the review evidence; the same comment is updated."
    case "invalid_reference":
      return "The pull request or evidence comment could not be verified. Check the pull request before retrying."
    default:
      return "Review evidence could not be delivered. Check the pull request and retry."
  }
}
