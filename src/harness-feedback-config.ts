import { agentToolEnvironment, workspaceStatusEnvironment } from "./agent-tool-config"
import { browserContainerEnvironment, type BrowserContainerSource } from "./browser-mcp"
import { isBranchConversation, KEY_PATTERN } from "./conversation-key"
import type { Env } from "./env"
import { HARNESS_FEEDBACK_INTAKE_KEY, HARNESS_FEEDBACK_REPORT_PATH, HARNESS_FEEDBACK_WORK_PREFIX } from "./harness-feedback-contract"
import { g1cSyntheticContainerEnvironment } from "./g1c-synthetic"
import { parseWorkspaceRepositorySelection } from "./workspace-repository"
import type { WorkspacePreflightFeedback } from "./workspace-preflight"

type FeedbackEnv = Pick<Env, "HARNESS_FEEDBACK_REPOSITORY" | "HARNESS_FEEDBACK_BASE_BRANCH" |
  "HARNESS_FEEDBACK_GITHUB_TOKEN" | "HARNESS_FEEDBACK_REPORT_TOKEN" | "HARNESS_FEEDBACK_WEBHOOK_SECRET" |
  "HARNESS_FEEDBACK_REPORTERS" | "HARNESS_FEEDBACK_ORIGIN" | "HARNESS_FEEDBACK_PUBLIC_ISSUE_READ" | "OPERATOR_TOKEN" | "CHECK_COLLECTOR_TOKEN" |
  "VAULT_GITHUB_CONSENT" | "AGENT_TOOLS_ORIGIN" | "AGENT_TOOLS_CONVERSATIONS" | "WORKSPACE_STATUS_ORIGIN" | "G1_SYNTHETIC_PROVIDER">

export function feedbackRepository(env: FeedbackEnv) {
  const slug = env.HARNESS_FEEDBACK_REPOSITORY
  if (!slug || !/^[A-Za-z0-9-]+\/[A-Za-z0-9_.-]+$/.test(slug) || /\.git$/i.test(slug)) return
  try {
    const { repository, baseBranch } = parseWorkspaceRepositorySelection({
      repository: `https://github.com/${slug}`, baseBranch: env.HARNESS_FEEDBACK_BASE_BRANCH ?? "main", workingBranch: "aboiteau/feedback-validation",
    })
    return { repository, baseBranch }
  } catch { return }
}

export function feedbackReportToken(env: FeedbackEnv): string | undefined {
  const token = env.HARNESS_FEEDBACK_REPORT_TOKEN
  if (!token || !/^[A-Za-z0-9_-]{32,256}$/.test(token)) return
  if ([env.OPERATOR_TOKEN, env.CHECK_COLLECTOR_TOKEN,
    env.HARNESS_FEEDBACK_GITHUB_TOKEN, env.HARNESS_FEEDBACK_WEBHOOK_SECRET].includes(token)) return
  return token
}

export function feedbackVerificationConfig(env: FeedbackEnv) {
  const token = env.HARNESS_FEEDBACK_GITHUB_TOKEN
  const config = feedbackRepository(env)
  if (config && (token || env.HARNESS_FEEDBACK_PUBLIC_ISSUE_READ === "1")) return { ...config, token }
  return undefined
}

function feedbackOrigin(value: string | undefined): string | undefined {
  try {
    const url = new URL(value ?? "")
    if (url.protocol === "https:" && url.href === `${url.origin}/`) return url.origin
  } catch { return undefined }
  return undefined
}

function reporterAllowed(key: string | undefined, allowlist: string | undefined): boolean {
  if (!key || isBranchConversation(key) || !KEY_PATTERN.test(key) || key === HARNESS_FEEDBACK_INTAKE_KEY || key.startsWith(HARNESS_FEEDBACK_WORK_PREFIX)) return false
  return Boolean(allowlist?.split(",").some(item => item.trim() === key))
}

export function feedbackRuntimeEnvironment(env: FeedbackEnv, key: string | undefined): Record<string, string> {
  if (key && /^harness-feedback:[1-9]\d*:[1-9]\d*$/.test(key) && feedbackRepository(env)) {
    return { HARNESS_FEEDBACK_AGENT: "1" }
  }
  return feedbackToolEnvironment(env, key)
}

/** Everything the conversation container needs at start: feedback tools and an optional browser. */
export function containerStartupEnvironment(env: FeedbackEnv & BrowserContainerSource, key: string | undefined, controlToken: string | undefined) {
  return {
    ...feedbackRuntimeEnvironment(env, key),
    ...agentToolEnvironment(env, key, controlToken),
    ...workspaceStatusEnvironment(env, key, controlToken),
    ...(isBranchConversation(key) ? {} : browserContainerEnvironment(env)),
    ...g1cSyntheticContainerEnvironment(env),
    ...(controlToken ? { CONTROL_TOKEN: controlToken } : {}),
  }
}

function feedbackToolEnvironment(env: FeedbackEnv, key: string | undefined): Record<string, string> {
  if (!reporterAllowed(key, env.HARNESS_FEEDBACK_REPORTERS) || !feedbackRepository(env) || !env.HARNESS_FEEDBACK_GITHUB_TOKEN) return {}
  const token = feedbackReportToken(env), origin = feedbackOrigin(env.HARNESS_FEEDBACK_ORIGIN)
  if (!token || !origin) return {}
  return { HARNESS_FEEDBACK_ORIGIN: origin, HARNESS_FEEDBACK_REPORT_TOKEN: token }
}

/** Configuration names the opt-in would still need; never values. */
function missingFeedbackConfig(env: FeedbackEnv): string[] {
  const missing: string[] = []
  if (!feedbackRepository(env)) missing.push("HARNESS_FEEDBACK_REPOSITORY")
  if (!env.HARNESS_FEEDBACK_GITHUB_TOKEN) missing.push("HARNESS_FEEDBACK_GITHUB_TOKEN")
  if (!feedbackReportToken(env)) missing.push("HARNESS_FEEDBACK_REPORT_TOKEN")
  if (!feedbackOrigin(env.HARNESS_FEEDBACK_ORIGIN)) missing.push("HARNESS_FEEDBACK_ORIGIN")
  return missing
}

/** The supervisor path a reporter can use without the agent-side tool. */
function supervisorFallback(env: FeedbackEnv): WorkspacePreflightFeedback["supervisor"] {
  if (!feedbackRepository(env) || !env.HARNESS_FEEDBACK_GITHUB_TOKEN || !feedbackReportToken(env)) return null
  return { path: HARNESS_FEEDBACK_REPORT_PATH, receipts: { created: "issue.url", unconfirmed: "reference" } }
}

/** Read-only view of the same configuration gate that provisions the reporting tool. */
export function feedbackPreflightCapability(env: FeedbackEnv, key: string | undefined): WorkspacePreflightFeedback | null {
  if (isBranchConversation(key)) return null
  if (Object.keys(feedbackToolEnvironment(env, key)).length > 0) {
    return { reporting: "available", reason: "enabled", supervisor: null, optIn: null }
  }
  const missing = missingFeedbackConfig(env)
  const optedIn = reporterAllowed(key, env.HARNESS_FEEDBACK_REPORTERS)
  return {
    reporting: "unavailable",
    reason: !optedIn && missing.length === 0 ? "not_opted_in" : "configuration_incomplete",
    supervisor: supervisorFallback(env),
    optIn: key ? { variable: "HARNESS_FEEDBACK_REPORTERS", conversationKey: key, missing } : null,
  }
}
