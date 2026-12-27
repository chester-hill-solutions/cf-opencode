/**
 * Permission policy shared by the Worker and the container.
 *
 * The container writes these rules into OpenCode's config (last match wins).
 * Reads/edits inside the workspace and web access are allowed; shell commands
 * are allowed only when they match the configured safe list, otherwise they ask
 * through the Slack approval buttons. Destructive commands are denied outright.
 * The policy tables and rule ordering live in blood/backend/permissions.blood.
 */

import { turnsBackend as backend } from "./blood/api-turns"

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
 * Flags that turn the allowlisted read commands `find` and `rg` into
 * deletion or execution. `find *` and `rg *` stay allowed for searching
 * (recorded user decision 2026-12-07); these flags are denied outright.
 *
 * This is a UX guardrail over command strings, **not** OS isolation. The same
 * deny list is reachable by quote-splitting a flag, by an allowed command that
 * runs repository code (`bun test`), and by any path that bypasses the
 * evaluator. G1's credential boundary is the egress proxy and the native uid
 * proof in R1-7/R1-7a, not these patterns.
 */
export const EXEC_FLAG_DENIES = [
  // Destructive: delete matched entries on the agent's filesystem.
  "find*-delete",
  "find*-delete *",
  // Process execution: the named script runs without naming the state root.
  "find*-exec *",
  "find*-execdir *",
  "find*-ok *",
  "find*-okdir *",
  // File writes to an arbitrary path, including harness state.
  "find*-fprint *",
  "find*-fprint0 *",
  "find*-fprintf *",
  "find*-fls *",
  // `rg --pre` runs a command per searched file.
  "rg*--pre*",
] as const

/**
 * Build the complete rule list for the container config. Order matters because
 * OpenCode uses the last matching rule: broad catch-all asks come first so
 * the specific allow/ask exceptions below them win, and hard denials come
 * last. Putting a catch-all after the allow list would have made every shell
 * command ask (and every edit ask) regardless of the list.
 *
 * `DENY_COMMANDS`, the exec-capable flag denials and the credential/SSRF
 * denials are appended regardless of settings. An operator may add denials but
 * cannot remove these: a settings save must not be able to turn the safety
 * policy off.
 */
export function buildPermissionRules(
  lists: PermissionLists = {},
  workspace = "/workspace",
  stateRoot = "/var/lib/aboiteau/state",
): PermissionRule[] {
  const shellDenies = [...(lists.deny ?? [])]
  for (const command of [...DENY_COMMANDS, ...EXEC_FLAG_DENIES]) {
    if (!shellDenies.includes(command)) shellDenies.push(command)
  }
  const rules = backend.buildPermissionRules({ ...lists, deny: shellDenies }, workspace, stateRoot)
  // Insert after the configured shell rules, before the state-root denials.
  const firstDeny = rules.findIndex(rule => rule.action === "shell" && rule.effect === "deny")
  rules.splice(firstDeny + shellDenies.length, 0, { action: "subagent", resource: "*", effect: "deny" })
  return rules
}
