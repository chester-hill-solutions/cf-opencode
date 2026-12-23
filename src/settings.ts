import type { InternetPolicy } from "./internet-policy"
/** Harness-wide settings, stored in the singleton Settings Durable Object. */

import { backend } from "./blood/backend"
import { DENY_COMMANDS, SAFE_COMMANDS } from "./permissions"
import type { AgentPolicy, AgentPolicyBounds } from "./agent-preferences"

export interface PermissionLists {
  /** Shell patterns allowed without asking. */
  allow: string[]
  /** Extra patterns that ask even if they match the catch-all. */
  ask: string[]
  /** Patterns denied outright. */
  deny: string[]
}

export interface HarnessSettings {
  workspaceRepo: string
  workspaceBranch: string
  /** provider/model or provider/model#variant */
  model: string
  /** Alarm poll cadence while a run is active. */
  pollSeconds: number
  /** Read OpenCode's event stream while the container is warm. */
  streaming: boolean
  /** Harness-wide daily spend cap in USD; 0 disables enforcement. */
  dailyBudgetUSD: number
  /** Maximum conversation containers running at once. */
  maxContainers: number
  permissions: PermissionLists
  policyBounds?: AgentPolicyBounds
  ownerPolicy?: Partial<AgentPolicy>
  internet?: InternetPolicy
  internetBounds?: InternetPolicy
  /** First-run connection state; written by the onboarding API, never by PUT. */
  onboarding: OnboardingState
  /** Bumped on every save; conversation DOs restart when it changes. */
  version: number
  updatedAt?: number
}

export interface OnboardingState {
  /** When a provider was connected for the first time. */
  opencodeConnectedAt?: number
  /** Agent-scoped encrypted provider inventory, independent of preferences. */
  providerRevision?: number
  providerExpiresAt?: number
  /** GitHub account connected for private repository access. */
  githubConnectedAt?: number
  githubLogin?: string
  /** When the operator finished (or explicitly skipped) the wizard. */
  completedAt?: number
}

export const DEFAULT_ALLOW = SAFE_COMMANDS.map((command) => `${command} *`)

/** Common legitimate-but-risky commands: explicit so operators can see and edit them. */
export const DEFAULT_ASK = [
  "git add *",
  "git commit *",
  "git push *",
  "git checkout *",
  "git switch *",
  "git merge *",
  "git rebase *",
  "bun add *",
  "bun install *",
  "bun remove *",
  "npm install *",
  "npm add *",
  "pnpm add *",
  "yarn add *",
  "curl *",
  "wget *",
  "ssh *",
  "scp *",
  "gh *",
  "docker *",
  "kubectl *",
  "terraform *",
  "ffmpeg *",
  "python *",
  "node *",
]

export const DEFAULT_DENY = [
  ...DENY_COMMANDS,
  "dd *",
  "mkfs*",
  "shutdown *",
  "reboot *",
  "chown -R *",
]

export const DEFAULT_POLL_SECONDS = backend.defaultPollSeconds()

export interface SettingsDefaults {
  WORKSPACE_REPO?: string
  WORKSPACE_BRANCH?: string
  OPENCODE_MODEL?: string
  POLL_SECONDS?: string
}

export function defaultSettings(env: SettingsDefaults): HarnessSettings {
  return {
    workspaceRepo: env.WORKSPACE_REPO ?? "",
    workspaceBranch: env.WORKSPACE_BRANCH ?? "main",
    model: env.OPENCODE_MODEL ?? "opencode/deepseek-v4.1-flash",
    pollSeconds: Number(env.POLL_SECONDS ?? DEFAULT_POLL_SECONDS) || DEFAULT_POLL_SECONDS,
    streaming: true,
    dailyBudgetUSD: 0,
    maxContainers: 2,
    permissions: { allow: DEFAULT_ALLOW, ask: DEFAULT_ASK, deny: DEFAULT_DENY },
    onboarding: {},
    version: 1,
  }
}

/**
 * Fill fields a record written by an older build may not contain. Reads must
 * never hand callers a settings object with a missing field, because both the
 * UI and the permission builder assume the whole shape is present.
 */
export function normalizeSettings(
  stored: Partial<HarnessSettings> | undefined,
  fallback: HarnessSettings,
): HarnessSettings {
  if (!stored) return fallback
  return backend.normalizeSettings(stored, fallback)
}

export const MAX_PERMISSION_PATTERNS = backend.maxPermissionPatterns()
export const MAX_PATTERN_LENGTH = backend.maxPatternLength()

export function validateSettings(
  input: unknown,
  base: HarnessSettings,
): { ok: true; value: HarnessSettings } | { ok: false; error: string } {
  return backend.validateSettings(input, base)
}
