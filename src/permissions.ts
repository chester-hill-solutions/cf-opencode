/**
 * Permission policy shared by the Worker and the container.
 *
 * The container writes these rules into OpenCode's config (last match wins).
 * Reads/edits inside the workspace and web access are allowed; shell commands
 * are allowed only when they match the configured safe list, otherwise they ask
 * through the Slack approval buttons. Destructive commands are denied outright.
 * The policy tables and rule ordering live in blood/backend/permissions.blood.
 */

import { backend } from "./blood/backend"

export type PermissionEffect = "allow" | "ask" | "deny"

export interface PermissionRule {
  action: string
  resource: string
  effect: PermissionEffect
}

/** Settings-supplied shell patterns. */
export interface PermissionLists {
  allow?: string[]
  ask?: string[]
  deny?: string[]
}

/** Read-only / build commands that do not need a Slack round trip. */
type SafeCommands = [
  "ls", "cat", "head", "tail", "rg", "find", "pwd", "jq", "wc", "file", "stat", "du", "diff", "tree",
  "which", "command -v", "git status", "git diff", "git log", "git show", "git branch", "git fetch",
  "git rev-list", "git rev-parse", "git reflog", "git remote -v", "git remote show", "git remote get-url",
  "git stash list", "git ls-files", "git ls-tree", "git cat-file", "git describe", "git shortlog",
  "git blame", "git grep", "bun test", "bun run typecheck", "node --version",
]
export const SAFE_COMMANDS: Readonly<SafeCommands> = backend.safeCommands() as SafeCommands

/** Commands that must never run, even with an "always allow". */
type DenyCommands = [
  "sudo *", "rm -rf *", "git push --force*", "git reset --hard*", "chmod 777 *", "curl * | sh",
  "curl * | bash", "wget * | sh",
]
export const DENY_COMMANDS: Readonly<DenyCommands> = backend.denyCommands() as DenyCommands

/**
 * Build the complete rule list for the container config. Order matters because
 * OpenCode uses the last matching rule: broad catch-all asks come first so
 * the specific allow/ask exceptions below them win, and hard denials come
 * last. `DENY_COMMANDS` and the credential/SSRF denials are appended regardless
 * of settings.
 */
export function buildPermissionRules(
  lists: PermissionLists = {},
  workspace = "/workspace",
  stateRoot = "/var/lib/aboiteau/state",
): PermissionRule[] {
  return backend.buildPermissionRules(lists, workspace, stateRoot)
}
