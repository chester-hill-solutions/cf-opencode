/**
 * The narrow commit request an agent may make in its bound checkout.
 *
 * The agent names the files and the message; it cannot ask for `--all`, amend,
 * force, or a pathspec that expands to files it did not list. Validation runs
 * in blood/backend/workspace_commit.blood.
 */
import { PUBLICATION_COMMIT } from "./workspace-publication-contract"
import { turnsBackend as backend } from "./blood/api-turns"

export const COMMIT_MESSAGE_LIMIT = 200
export const COMMIT_PATHS_LIMIT = 50
export const COMMIT_PATH_LIMIT = 400

export interface CommitRequest {
  message: string
  paths: string[]
}

/** A request the container can run without a shell or a pathspec surprise. */
export function parseCommitRequest(value: unknown): CommitRequest | string {
  const result = backend.parseCommitRequest<CommitRequest>(value)
  if (result.ok && result.value !== undefined) return result.value
  return result.error ?? "invalid commit request"
}

/** Use the selected-path commit's own full object ID, rather than a later HEAD read. */
export function workspaceCommitArgs({ message, paths }: CommitRequest): string[] {
  return ["-c", "core.abbrev=no", "-c", "color.ui=false", "commit", "--no-verify", "-m", message, "--", ...paths]
}

export async function committedWorkspaceRevision(
  output: string,
  git: (args: string[]) => Promise<{ code: number; output: string }>,
): Promise<{ commit: string; tree: string }> {
  // Git's C-locale commit summary starts with the ref (or detached HEAD),
  // an optional root-commit marker and the object ID reported by that command.
  const commit = /^\[(?:\S+|detached HEAD)(?: \(root-commit\))? ([a-f0-9]+)\](?: |$)/.exec(output)?.[1]
  if (!commit || !PUBLICATION_COMMIT.test(commit)) return { commit: "", tree: "" }
  const tree = await git(["rev-parse", "--verify", commit + "^{tree}"])
  const id = tree.output.trim()
  return { commit, tree: tree.code === 0 && PUBLICATION_COMMIT.test(id) ? id : "" }
}
