import type { WorkspaceReview, WorkspaceReviewCheck, WorkspaceReviewHead } from "../workspace-review"
import type { WorkspaceCheckExecution } from "../workspace-check-dispatch"
import { workBackend as backend } from "../blood/api-work"

export interface RetainedReviewCheck {
  check: WorkspaceReviewCheck
  profile?: string
}

/** The caller has already matched the receipt to its immutable request and source. */
export function comparisonProfile(execution: WorkspaceCheckExecution | undefined): string | undefined {
  const result = backend.comparisonProfile(execution)
  return result.ok ? result.profile : undefined
}

/** Compare only retained base checks and checks on the exact observed head. */
export function compareRetainedChecks(
  rows: RetainedReviewCheck[], baseCommit: string, head: WorkspaceReviewHead | null,
): { baselineChecks: WorkspaceReview["coverage"]["baselineChecks"]; baselineComparisons: NonNullable<WorkspaceReview["baselineComparisons"]> } {
  return backend.compareRetainedChecks(rows, baseCommit, head)
}
