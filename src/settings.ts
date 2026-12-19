import type { InternetPolicy } from "./internet-policy"
/** Harness-wide settings, stored in the singleton Settings Durable Object. */

import { DENY_COMMANDS, EXEC_FLAG_DENIES, SAFE_COMMANDS } from "./permissions"
import { isTurnModel } from "./turn-model"
import type { TurnDeadlineAdminConfig, TurnDeadlineOverride } from "./turn-deadline"
import { turnDeadlineSettingsPatch } from "./turn-deadline-settings"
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
  // Flags that turn an allowlisted search into deletion or execution. Listed
  // for operator visibility; `buildPermissionRules` re-adds them regardless.
  ...EXEC_FLAG_DENIES,
  "dd *",
  "mkfs*",
  "shutdown *",
  "reboot *",
  "chown -R *",
]

export const DEFAULT_POLL_SECONDS = 2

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
  const permissions = stored.permissions
  return {
    ...fallback,
    ...stored,
    workspaceRepo: stored.workspaceRepo ?? fallback.workspaceRepo,
    workspaceBranch: stored.workspaceBranch ?? fallback.workspaceBranch,
    model: stored.model ?? fallback.model,
    pollSeconds: stored.pollSeconds ?? fallback.pollSeconds,
    streaming: stored.streaming ?? fallback.streaming,
    dailyBudgetUSD: stored.dailyBudgetUSD ?? fallback.dailyBudgetUSD,
    maxContainers: stored.maxContainers ?? fallback.maxContainers,
    permissions: {
      allow: Array.isArray(permissions?.allow) ? permissions.allow : fallback.permissions.allow,
      ask: Array.isArray(permissions?.ask) ? permissions.ask : fallback.permissions.ask,
      deny: Array.isArray(permissions?.deny) ? permissions.deny : fallback.permissions.deny,
    },
    onboarding: stored.onboarding ?? {},
    version: stored.version ?? fallback.version,
  }
}

export const MAX_PERMISSION_PATTERNS = 200
export const MAX_PATTERN_LENGTH = 200

function validSettingsModel(value: unknown, current: string): value is string {
  // Live catalogues can use nested IDs. Preserve a verified choice on unrelated writes.
  if (value === current && isTurnModel(value)) return true
  return typeof value === "string" && /^[^/\s]+\/[^/\s]+(#[\w.-]+)?$/.test(value)
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && !Array.isArray(value)
}

export function validateSettings(
  input: unknown,
  base: HarnessSettings,
): { ok: true; value: HarnessSettings } | { ok: false; error: string } {
  if (!input || !isObjectRecord(input)) return { ok: false, error: "body must be an object" }
  const body = input as Record<string, unknown>

  const workspaceRepo = body.workspaceRepo ?? base.workspaceRepo
  // Empty is the repo-free default: general work is a first-class outcome, and
  // a repository is selected per conversation rather than pinned for the whole
  // installation.
  if (typeof workspaceRepo !== "string" || !/^(?:https?:\/\/\S+)?$/.test(workspaceRepo)) {
    return { ok: false, error: "workspaceRepo must be an empty string or an http(s) URL" }
  }

  const workspaceBranch = body.workspaceBranch ?? base.workspaceBranch
  if (typeof workspaceBranch !== "string" || !/^[A-Za-z0-9._/-]{1,200}$/.test(workspaceBranch)) {
    return { ok: false, error: "workspaceBranch is not a valid branch name" }
  }

  const model = body.model ?? base.model
  if (!validSettingsModel(model, base.model)) {
    return { ok: false, error: "model must be provider/model or provider/model#variant" }
  }

  const pollSeconds = body.pollSeconds ?? base.pollSeconds
  if (typeof pollSeconds !== "number" || !Number.isInteger(pollSeconds) || pollSeconds < 2 || pollSeconds > 60) {
    return { ok: false, error: "pollSeconds must be an integer between 2 and 60" }
  }

  const streaming = body.streaming ?? base.streaming
  if (typeof streaming !== "boolean") return { ok: false, error: "streaming must be a boolean" }

  const dailyBudgetUSD = body.dailyBudgetUSD ?? base.dailyBudgetUSD
  if (
    typeof dailyBudgetUSD !== "number" ||
    !Number.isFinite(dailyBudgetUSD) ||
    dailyBudgetUSD < 0 ||
    dailyBudgetUSD > 100_000
  ) {
    return { ok: false, error: "dailyBudgetUSD must be a number between 0 and 100000" }
  }

  const maxContainers = body.maxContainers ?? base.maxContainers
  if (
    typeof maxContainers !== "number" ||
    !Number.isInteger(maxContainers) ||
    maxContainers < 1 ||
    maxContainers > 10
  ) {
    return { ok: false, error: "maxContainers must be an integer between 1 and 10" }
  }

  const permissionsInput = (body.permissions ?? base.permissions) as Record<string, unknown>
  const permissions: PermissionLists = { allow: [], ask: [], deny: [] }
  for (const key of ["allow", "ask", "deny"] as const) {
    const list = permissionsInput?.[key] ?? base.permissions[key]
    if (!Array.isArray(list) || list.length > MAX_PERMISSION_PATTERNS) {
      return { ok: false, error: `permissions.${key} must be an array of at most ${MAX_PERMISSION_PATTERNS} patterns` }
    }
    for (const pattern of list) {
      if (typeof pattern !== "string" || !pattern.trim() || pattern.length > MAX_PATTERN_LENGTH) {
        return { ok: false, error: `permissions.${key} contains an invalid pattern` }
      }
    }
    permissions[key] = (list as string[]).map((pattern) => pattern.trim())
  }

  const deadline = turnDeadlineSettingsPatch(body, base)
  if (!deadline.ok) return deadline

  return {
    ok: true,
    value: {
      workspaceRepo,
      workspaceBranch,
      model,
      pollSeconds,
      streaming,
      dailyBudgetUSD,
      maxContainers,
      permissions,
      ...deadline.fields,
      onboarding: base.onboarding ?? {},
      version: base.version,
    },
  }
}
