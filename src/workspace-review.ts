import type { WorkspaceCheckLocalReceipt } from "./workspace-check"
import type { WorkspaceRepositoryBinding } from "./workspace-repository"
import type { PublicationReceipt } from "./workspace-publication-contract"
import type { ReviewEvidenceSummary } from "./workspace-review-evidence"
import type { WorkspaceRevisionSelection } from "./workspace-revision"

export interface WorkspaceReviewHead {
  commit: string
  tree: string
  observedAt: number
}

export interface WorkspaceReviewCheck {
  requestID: string
  argv: string[]
  commit: string
  tree: string | null
  status: "requested" | "exported" | "queued" | "claimed" | "completed"
  comparison: "matches" | "different" | "unknown"
  result: Pick<WorkspaceCheckLocalReceipt, "outcome" | "exitCode" | "finishedAt" | "provenance"> & {
    cleanup: "confirmed" | "reconciled" | "unconfirmed"
  } | null
}

export interface WorkspaceReview {
  repository: Pick<WorkspaceRepositoryBinding, "bindingID" | "repository" | "baseBranch" | "workingBranch" | "baseCommit" | "status"> | null
  head: WorkspaceReviewHead | null
  checks: WorkspaceReviewCheck[]
  coverage: {
    worktree: "unverified"
    baselineChecks: "not_run"
    testOrConfigChanges: "not_evaluated"
    acceptanceCriteria: "not_recorded"
  }
}

interface ReviewPublicationRequest {
  requestID: string
  revision: WorkspaceRevisionSelection
}

export interface WorkspacePublicationReview {
  pending: ReviewPublicationRequest | null
  publication: PublicationReceipt | null
  evidence?: ReviewEvidenceSummary | null
  stale: ReviewPublicationRequest | null
}

export interface SlackWorkspaceReview {
  review: WorkspaceReview
  publication: WorkspacePublicationReview | null
}
