import { z } from "zod"
import { workBackend as backend } from "./blood/api-work"

export const WORKSPACE_GITHUB_CI_PATH = "/workspace/review/github-ci"
export const WORKSPACE_GITHUB_CI_AUTHORITY_HEADER = "x-work-review-github-ci"
export const WORKSPACE_GITHUB_CI_RUN_LIMIT = 8
export const WORKSPACE_GITHUB_CI_REVISION_LIMIT = 6
const positiveInteger = z.number().int().positive().safe()
const timestamp = z.number().int().nonnegative().max(8_640_000_000_000_000)
const commit = z.string().regex(/^[0-9a-f]{40}$/)

export const workspaceGitHubCIRunSchema = z.strictObject({
  runID: positiveInteger,
  attempt: positiveInteger,
  workflowID: positiveInteger,
  name: z.string().trim().min(1).max(160).regex(/^[^\p{Cc}\p{Cf}]+$/u),
  status: z.enum(["queued", "in_progress", "completed", "requested", "waiting", "pending"]),
  conclusion: z.enum(["success", "failure", "cancelled", "timed_out", "action_required", "neutral", "skipped", "stale", "startup_failure"]).nullable(),
  updatedAt: timestamp,
  url: z.string().max(256),
}).refine(run => (run.status === "completed") === (run.conclusion !== null))

export type WorkspaceGitHubCIRun = z.infer<typeof workspaceGitHubCIRunSchema>

export const workspaceGitHubCIObservationSchema = z.strictObject({
  commit,
  tree: commit,
  observedAt: timestamp,
  runs: z.array(workspaceGitHubCIRunSchema).max(WORKSPACE_GITHUB_CI_RUN_LIMIT),
  truncated: z.boolean(),
})

export type WorkspaceGitHubCIObservation = z.infer<typeof workspaceGitHubCIObservationSchema>

export interface WorkspaceGitHubCIReview {
  current: "unverified" | "observed" | "unknown"
  observations: WorkspaceGitHubCIObservation[]
  unavailable?: true
}

export function workspaceGitHubCIRunURL(repository: string, run: Pick<WorkspaceGitHubCIRun, "runID" | "attempt">): string {
  return backend.workspaceGitHubCIRunURL(repository, run.runID, run.attempt)
}
