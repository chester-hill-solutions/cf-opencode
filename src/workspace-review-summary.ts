import { turnsBackend as backend } from "./blood/api-turns"
import type { WorkspacePatchRevision } from "./workspace-patch"
import type { WorkOrder } from "./work-order"
import type { WorkspaceRepositoryReceipt } from "./workspace-repository"
import type { WorkspaceReviewCheck } from "./workspace-review"
import { WORKSPACE_GITHUB_CI_RUN_LIMIT, workspaceGitHubCIRunSchema, type WorkspaceGitHubCIReview } from "./workspace-github-ci"

export type WorkspaceReviewSummaryOrder = {
  turnID: string
  acceptedAt: number
  order?: Pick<WorkOrder, "goal" | "acceptanceCriteria">
}

export interface WorkspaceReviewSummaryInput {
  binding: WorkspaceRepositoryReceipt
  revision: WorkspacePatchRevision
  observedAt: number
  order: WorkspaceReviewSummaryOrder | null
  checks: readonly WorkspaceReviewCheck[]
  githubCI?: WorkspaceGitHubCIReview
}

function validateGitHubRuns(input: WorkspaceReviewSummaryInput): void {
  const ci = input.githubCI
  if (!ci || ci.unavailable) return
  const exact = ci.observations.find(observation => observation.commit === input.revision.commit && observation.tree === input.revision.tree)
  if (!exact) return
  for (const value of exact.runs.slice(0, WORKSPACE_GITHUB_CI_RUN_LIMIT)) workspaceGitHubCIRunSchema.parse(value)
}

/** Portable plaintext summary of one reviewed repository revision and its bounded evidence.
 * Rendering and validation run in blood/backend/workspace_review_summary.blood. */
export function formatWorkspaceReviewSummary(input: WorkspaceReviewSummaryInput): string {
  const result = backend.formatWorkspaceReviewSummary(input)
  if (!result.ok && result.error !== "Workspace review summary exceeded its output limit.") throw new Error(result.error)
  validateGitHubRuns(input)
  if (!result.ok) throw new Error(result.error)
  return result.text
}

export function workspaceReviewSummaryFilename(commit: string): string {
  const result = backend.workspaceReviewSummaryFilename(commit)
  if (!result.ok) throw new Error(result.error)
  return result.text
}
