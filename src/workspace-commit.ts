/**
 * The narrow commit request an agent may make in its bound checkout.
 *
 * The agent names the files and the message; it cannot ask for `--all`, amend,
 * force, or a pathspec that expands to files it did not list.
 */

import { printable } from "./printable"
import { PUBLICATION_COMMIT } from "./workspace-publication-contract"

export const COMMIT_MESSAGE_LIMIT = 200
export const COMMIT_PATHS_LIMIT = 50
export const COMMIT_PATH_LIMIT = 400
const REQUEST_KEYS = ["message", "paths"]
const FORBIDDEN = "*?[]{}!:\\"

export interface CommitRequest {
  message: string
  paths: string[]
}

function message(value: unknown): string | undefined {
  if (typeof value !== "string") return
  const text = value.replace(/\s+/g, " ").trim()
  if (!text || text.length > COMMIT_MESSAGE_LIMIT || !printable(text)) return
  return text
}

function forbidden(path: string): boolean {
  for (const character of path) {
    if (FORBIDDEN.includes(character) || character.charCodeAt(0) < 32) return true
  }
  return false
}

function unsafeShape(path: string): boolean {
  return path.startsWith("/") || path.includes("..") || path.startsWith("-") || forbidden(path)
}

function credentialPath(path: string): boolean {
  return path === ".git" || path.startsWith(".git/") || path === ".env" || path.startsWith(".env.") || path.includes("/.env")
}

/** One listed file: relative, literal, and never a credential or git internal. */
function validPath(item: unknown): string | undefined {
  if (typeof item !== "string") return
  const path = item.trim()
  if (!path || path.length > COMMIT_PATH_LIMIT || unsafeShape(path) || credentialPath(path)) return
  return path
}

function paths(value: unknown): string[] | undefined {
  if (!Array.isArray(value) || value.length === 0 || value.length > COMMIT_PATHS_LIMIT) return
  const accepted: string[] = []
  for (const item of value) {
    const path = validPath(item)
    if (!path) return
    accepted.push(path)
  }
  return [...new Set(accepted)]
}

/** A request the container can run without a shell or a pathspec surprise. */
export function parseCommitRequest(value: unknown): CommitRequest | string {
  if (!value || typeof value !== "object" || Array.isArray(value)) return "invalid commit request"
  const input = value as Record<string, unknown>
  if (Object.keys(input).some(key => !REQUEST_KEYS.includes(key))) return "invalid commit request"
  const text = message(input.message)
  const files = paths(input.paths)
  if (!text) return `message must be 1-${COMMIT_MESSAGE_LIMIT} printable characters`
  if (!files) return `paths must be 1-${COMMIT_PATHS_LIMIT} repository files`
  return { message: text, paths: files }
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
