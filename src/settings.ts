import type { InternetPolicy } from "./internet-policy"
/** Harness-wide settings, stored in the singleton Settings Durable Object. */

import { DENY_COMMANDS, EXEC_FLAG_DENIES } from "./permissions"
import type { TurnDeadlineAdminConfig, TurnDeadlineOverride } from "./turn-deadline"
import { turnDeadlineSettingsPatch } from "./turn-deadline-settings"
import { turnsBackend as backend } from "./blood/api-turns"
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
  /** Operator turn-deadline authority and defaults. Absent or disabled observes only. */
  turnDeadline?: TurnDeadlineAdminConfig
  /** Optional agent defaults within the operator caps; never grants authority. */
  turnDeadlineAgent?: TurnDeadlineOverride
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

export const DEFAULT_ALLOW = backend.defaultAllow()

/** Common legitimate-but-risky commands: explicit so operators can see and edit them. */
export const DEFAULT_ASK = backend.defaultAsk()

export const DEFAULT_DENY = backend.defaultDeny()
DEFAULT_DENY.splice(DENY_COMMANDS.length, 0, ...EXEC_FLAG_DENIES)

export const DEFAULT_POLL_SECONDS = backend.defaultPollSeconds() as 2

export interface SettingsDefaults {
  WORKSPACE_REPO?: string
  WORKSPACE_BRANCH?: string
  OPENCODE_MODEL?: string
  POLL_SECONDS?: string
}

export function defaultSettings(env: SettingsDefaults): HarnessSettings {
  const defaults = backend.defaultSettings<HarnessSettings>({
    WORKSPACE_REPO: env.WORKSPACE_REPO,
    WORKSPACE_BRANCH: env.WORKSPACE_BRANCH,
    OPENCODE_MODEL: env.OPENCODE_MODEL,
    POLL_SECONDS: env.POLL_SECONDS,
  })
  defaults.permissions.deny = [...DEFAULT_DENY]
  return defaults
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

export const MAX_PERMISSION_PATTERNS = backend.maxPermissionPatterns() as 200
export const MAX_PATTERN_LENGTH = backend.maxPatternLength() as 200

export function validateSettings(
  input: unknown,
  base: HarnessSettings,
): { ok: true; value: HarnessSettings } | { ok: false; error: string } {
  const result = backend.validateSettings(input, base)
  if (!result.ok) return result
  if (!input || typeof input !== "object" || Array.isArray(input)) return { ok: false, error: "body must be an object" }
  const deadline = turnDeadlineSettingsPatch(input as Record<string, unknown>, base)
  if (!deadline.ok) return deadline
  return { ok: true, value: { ...result.value, ...deadline.fields } }
}
