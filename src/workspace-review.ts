import type { WorkspaceCheckLocalReceipt } from "./workspace-check"
import type { WorkspaceRepositoryBinding } from "./workspace-repository"
import type { DraftRejectionStatus, PublicationReceipt } from "./workspace-publication-contract"
import type { ReviewEvidenceSummary } from "./workspace-review-evidence"
import type { WorkspaceRevisionSelection } from "./workspace-revision"
import type { WorkspaceOfflineSetupReview } from "./workspace-offline-setup-report"
import type { WorkspaceProjectSetupReview } from "./workspace-project-setup-report"
import type { WorkspaceGitHubCIReview } from "./workspace-github-ci"

export const WORKSPACE_REVIEW_RESTORE_PATH = "/workspace/review/restore"
export const WORKSPACE_REVIEW_SUMMARY_PATH = "/workspace/review/summary"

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
  restore?: "available" | "no_checkpoint"
  checks: WorkspaceReviewCheck[]
  offlineSetup?: WorkspaceOfflineSetupReview[]
  offlineSetupUnavailable?: true
  projectSetup?: WorkspaceProjectSetupReview[]
  projectSetupUnavailable?: true
  githubCI?: WorkspaceGitHubCIReview
  /** Request IDs of retained checks with the same observed execution profile. */
  baselineComparisons?: Array<{ baseRequestID: string; headRequestID: string }>
  coverage: {
    worktree: "unverified"
    baselineChecks: "not_run" | "recorded"
    testOrConfigChanges: "not_evaluated"
    acceptanceCriteria: "not_recorded"
  }
}

interface ReviewPublicationRequest {
  requestID: string
  revision: WorkspaceRevisionSelection
}

export interface WorkspacePublicationReview {
  pending: (ReviewPublicationRequest & {
    pushStatus?: "not_attempted" | "unknown" | "verified"
    draftStatus?: "not_attempted" | "matched" | "rejected" | "unknown"
    draftRejection?: DraftRejectionStatus
  }) | null
  publication: PublicationReceipt | null
  evidence?: ReviewEvidenceSummary | null
  stale: ReviewPublicationRequest | null
}

export interface SlackWorkspaceReview {
  review: WorkspaceReview
  publication: WorkspacePublicationReview | null
}
