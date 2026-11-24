import { KEY_PATTERN } from "./conversation-key"
import type { Env } from "./env"
import { HARNESS_FEEDBACK_INTAKE_KEY, HARNESS_FEEDBACK_WORK_PREFIX } from "./harness-feedback-contract"
import { parseWorkspaceRepositorySelection } from "./workspace-repository"

type FeedbackEnv = Pick<Env, "HARNESS_FEEDBACK_REPOSITORY" | "HARNESS_FEEDBACK_BASE_BRANCH" |
  "HARNESS_FEEDBACK_GITHUB_TOKEN" | "HARNESS_FEEDBACK_REPORT_TOKEN" | "HARNESS_FEEDBACK_WEBHOOK_SECRET" |
  "HARNESS_FEEDBACK_REPORTERS" | "HARNESS_FEEDBACK_ORIGIN" | "HARNESS_FEEDBACK_PUBLIC_ISSUE_READ" | "API_TOKEN" | "MCP_TOKEN" | "CHECK_COLLECTOR_TOKEN">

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
  if ([env.API_TOKEN, env.MCP_TOKEN, env.CHECK_COLLECTOR_TOKEN,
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
  if (!key || !KEY_PATTERN.test(key) || key === HARNESS_FEEDBACK_INTAKE_KEY || key.startsWith(HARNESS_FEEDBACK_WORK_PREFIX)) return false
  return Boolean(allowlist?.split(",").some(item => item.trim() === key))
}

export function feedbackRuntimeEnvironment(env: FeedbackEnv, key: string | undefined): Record<string, string> {
  if (key && /^harness-feedback:[1-9]\d*:[1-9]\d*$/.test(key) && feedbackRepository(env)) {
    return { HARNESS_FEEDBACK_AGENT: "1" }
  }
  return feedbackToolEnvironment(env, key)
}

export function feedbackContainerEnvironment(env: FeedbackEnv, key: string | undefined, controlToken: string | undefined) {
  return { ...feedbackRuntimeEnvironment(env, key), ...(controlToken ? { CONTROL_TOKEN: controlToken } : {}) }
}

function feedbackToolEnvironment(env: FeedbackEnv, key: string | undefined): Record<string, string> {
  if (!reporterAllowed(key, env.HARNESS_FEEDBACK_REPORTERS) || !feedbackRepository(env) || !env.HARNESS_FEEDBACK_GITHUB_TOKEN) return {}
  const token = feedbackReportToken(env), origin = feedbackOrigin(env.HARNESS_FEEDBACK_ORIGIN)
  if (!token || !origin) return {}
  return { HARNESS_FEEDBACK_ORIGIN: origin, HARNESS_FEEDBACK_REPORT_TOKEN: token }
}
