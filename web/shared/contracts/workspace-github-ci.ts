import type { WorkspaceGitHubCIRun } from "../../../src/workspace-github-ci"

export const WORKSPACE_GITHUB_CI_PATH = "/workspace/review/github-ci"

export function workspaceGitHubCIRunURL(repository: string, run: Pick<WorkspaceGitHubCIRun, "runID" | "attempt">): string {
  return `${repository}/actions/runs/${run.runID}/attempts/${run.attempt}`
}
