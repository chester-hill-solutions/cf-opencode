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
export const SAFE_COMMANDS: readonly string[] = backend.safeCommands()

/** Commands that must never run, even with an "always allow". */
export const DENY_COMMANDS: readonly string[] = backend.denyCommands()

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
