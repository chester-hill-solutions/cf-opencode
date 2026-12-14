/**
 * Permission policy shared by the Worker and the container.
 *
 * The container writes these rules into OpenCode's config (last match wins).
 * Reads/edits inside the workspace and web access are allowed; shell commands
 * are allowed only when they match the configured safe list, otherwise they ask
 * through the Slack approval buttons. Destructive commands are denied outright.
 */

import { REPOSITORY_INSPECTION } from "./repository-inspection"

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

/**
 * Read-only / build commands that do not need a Slack round trip.
 *
 * Only simple commands belong here. A compound command (`cd x && git log`,
 * `cat a | grep b`) does not match any entry, and deliberately so: a pattern
 * with a trailing wildcard would let anything after `;` ride along, and the
 * deny list is anchored at the start of the command. The prompt asks the agent
 * for one plain command per call instead.
 */
export const SAFE_COMMANDS = [
  "ls",
  "cat",
  "head",
  "tail",
  "rg",
  "find",
  "pwd",
  "jq",
  "wc",
  "file",
  "stat",
  "du",
  "diff",
  "tree",
  "which",
  "command -v",
  "git status",
  "git diff",
  "git log",
  "git show",
  "git branch",
  "git fetch",
  "git rev-list",
  "git rev-parse",
  "git reflog",
  "git remote -v",
  "git remote show",
  "git remote get-url",
  "git stash list",
  "git ls-files",
  "git ls-tree",
  "git cat-file",
  "git describe",
  "git shortlog",
  "git blame",
  "git grep",
  "bun test",
  "bun run typecheck",
  "node --version",
] as const

/** Commands that must never run, even with an "always allow". */
export const DENY_COMMANDS = [
  "sudo *",
  "rm -rf *",
  "git push --force*",
  "git reset --hard*",
  "chmod 777 *",
  "curl * | sh",
  "curl * | bash",
  "wget * | sh",
] as const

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
  // The live state root holds OpenCode's config and provider credentials. It
  // must be denied explicitly: the old `.state` patterns below only covered the
  // legacy layout, so allowlisted readers (`cat *`, `rg *`, …) could read it.
  const state = stateRoot.replace(/\/+$/, "") || "/var/lib/aboiteau/state"
  const stateShellDenies = [
    `*${state}*`,
    "*$HOME*",
    "*${HOME}*",
    "*$XDG_CONFIG_HOME*",
    "*${XDG_CONFIG_HOME}*",
    "*$XDG_DATA_HOME*",
    "*${XDG_DATA_HOME}*",
    // `~` expands to the state root, so any tilde path is harness state.
    "*~*",
  ]
  return [
    // Broad baselines first; the specific exceptions below must follow them.
    // `read /** ask` makes the outside-workspace default explicit instead of
    // relying on the upstream pass-through, matching the edit baseline.
    { action: "shell", resource: "*", effect: "ask" },
    { action: REPOSITORY_INSPECTION, resource: "*", effect: "ask" },
    { action: "edit", resource: "/**", effect: "ask" },
    { action: "read", resource: "/**", effect: "ask" },
    { action: "read", resource: `${workspace}/**`, effect: "allow" },
    { action: "edit", resource: `${workspace}/**`, effect: "allow" },
    { action: "webfetch", resource: "*", effect: "allow" },
    { action: "websearch", resource: "*", effect: "allow" },
    ...(lists.allow ?? []).map((resource) => ({ action: "shell", resource, effect: "allow" as const })),
    ...(lists.ask ?? []).map((resource) => ({ action: "shell", resource, effect: "ask" as const })),
    ...shellDenies.map((resource) => ({ action: "shell", resource, effect: "deny" as const })),
    // A scoped branch is started by the host under its own grant. An
    // ordinary model turn cannot opt into extra workers or ask to do so.
    { action: "subagent", resource: "*", effect: "deny" },
    // Harness state holds the OpenCode config and provider credentials.
    ...stateShellDenies.map((resource) => ({ action: "shell", resource, effect: "deny" as const })),
    { action: "shell", resource: "*169.254.169.254*", effect: "deny" },
    { action: "shell", resource: "*.state*", effect: "deny" },
    // Shell rules match command strings, so this covers dotenv arguments and
    // also denies commands that merely mention a dotenv file.
    { action: "shell", resource: "*.env*", effect: "deny" },
    // Quote-concatenation splits the literal name ("cat .e''nv" reaches the
    // same file) while keeping ".env" out of the command string. Deny the
    // split forms at each intra-name position; general shell normalization
    // and indirection stay with the native R1-7 matrix, not this guardrail.
    ...["*''env*", "*.e''nv*", "*.en''v*", '*""env*', '*.e""nv*', '*.en""v*'].map((resource) => ({ action: "shell", resource, effect: "deny" as const })),
    { action: "webfetch", resource: "*169.254.169.254*", effect: "deny" },
    { action: "read", resource: "**/.ssh/**", effect: "deny" },
    { action: "edit", resource: "**/.ssh/**", effect: "deny" },
    { action: "read", resource: "**/.env*", effect: "deny" },
    { action: "edit", resource: "**/.env*", effect: "deny" },
    { action: "read", resource: `${workspace}/.state/**`, effect: "deny" },
    { action: "edit", resource: `${workspace}/.state/**`, effect: "deny" },
    { action: "read", resource: "/**/.state/**", effect: "deny" },
    { action: "edit", resource: "/**/.state/**", effect: "deny" },
    { action: "read", resource: `${state}/**`, effect: "deny" },
    { action: "edit", resource: `${state}/**`, effect: "deny" },
  ]
}
