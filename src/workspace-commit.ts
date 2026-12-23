/**
 * The narrow commit request an agent may make in its bound checkout.
 *
 * The agent names the files and the message; it cannot ask for `--all`, amend,
 * force, or a pathspec that expands to files it did not list. Validation runs
 * in blood/backend/workspace_commit.blood.
 */
import { backend } from "./blood/backend"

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
