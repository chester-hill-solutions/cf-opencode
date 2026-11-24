import { HARNESS_FEEDBACK_LABEL, HARNESS_FEEDBACK_READY, type HarnessFeedbackReport } from "./harness-feedback-contract"
import { readBoundedJsonResponse } from "./http-json"
import { retryAfterSeconds } from "./backoff"
import { z } from "zod"

const issueLabels = z.array(z.object({ name: z.string() })).max(100)
const issueNumber = z.number().int().positive().safe()
const issueLink = z.object({ number: issueNumber, html_url: z.string(), labels: issueLabels })
const issueDetails = issueLink.extend({ title: z.string().max(128), body: z.string().max(8_000), state: z.literal("open"), pull_request: z.never().optional() })
const labeledIssue = z.object({
  action: z.literal("labeled"), label: z.object({ name: z.literal(HARNESS_FEEDBACK_READY) }),
  sender: z.object({ type: z.literal("User") }),
  repository: z.object({ full_name: z.string(), id: issueNumber }), issue: issueDetails,
})

export type FeedbackIssue = z.infer<typeof issueDetails>
export type FeedbackApproval = { repositoryID: number; issue: FeedbackIssue }
export type FeedbackIssueReceipt = { number: number; url: string; labeled: boolean }

const MARKER = /^<!-- aboiteau-harness-feedback:v1 [a-f0-9]{64} -->\n/

function hasLabel(labels: FeedbackIssue["labels"], name: string): boolean {
  return labels.some(label => label.name === name)
}

function isApproved(issue: FeedbackIssue, repository: string): boolean {
  return issue.html_url.toLowerCase() === `${repository}/issues/${issue.number}` && MARKER.test(issue.body) &&
    hasLabel(issue.labels, HARNESS_FEEDBACK_LABEL) && hasLabel(issue.labels, HARNESS_FEEDBACK_READY)
}

/** The approval event names one open issue on the configured repository. */
export function feedbackApproval(value: unknown, repository: string): FeedbackApproval | undefined {
  const parsed = labeledIssue.safeParse(value)
  if (!parsed.success) return
  const { repository: source, issue } = parsed.data
  if (`https://github.com/${source.full_name.toLowerCase()}` !== repository || !isApproved(issue, repository)) return
  return { repositoryID: source.id, issue }
}

export async function feedbackFingerprint(report: HarnessFeedbackReport): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(report)))
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("")
}

function issueBody(report: HarnessFeedbackReport, fingerprint: string): string {
  const description = report.description.split(/\r?\n/).map(line => `    ${line}`).join("\n")
  return `<!-- aboiteau-harness-feedback:v1 ${fingerprint} -->\n\n**Category** ${report.category}\n\n${description}\n`
}

export type IssueWrite = { status: "created"; receipt: FeedbackIssueReceipt } | { status: "rejected" | "unknown" }

function githubRequest(repository: string, token: string | undefined, path: string, body?: unknown): Request {
  return new Request(`https://api.github.com/repos/${new URL(repository).pathname.slice(1)}/issues${path}`, {
    headers: { accept: "application/vnd.github+json", ...(token ? { authorization: `Bearer ${token}` } : {}),
      "user-agent": "Aboiteau-Harness-Feedback", "x-github-api-version": "2022-11-28",
      ...(body === undefined ? {} : { "content-type": "application/json" }) },
    redirect: "manual", signal: AbortSignal.timeout(body === undefined ? 2_500 : 5_000),
    ...(body === undefined ? {} : { method: "POST", body: JSON.stringify(body) }),
  })
}

export async function createFeedbackIssue(
  repository: string, token: string, report: HarnessFeedbackReport, fingerprint: string,
): Promise<IssueWrite> {
  try {
    const response = await fetch(githubRequest(repository, token, "", {
      title: `[Harness] ${report.title.replaceAll("@", "＠")}`,
      body: issueBody(report, fingerprint), labels: [HARNESS_FEEDBACK_LABEL],
    }))
    if (response.status !== 201) {
      await response.body?.cancel().catch(() => {})
      return { status: [400, 401, 403, 404, 410, 422, 429].includes(response.status) ? "rejected" : "unknown" }
    }
    const parsed = issueLink.safeParse(await readBoundedJsonResponse(response, 64_000, 5_000))
    if (!parsed.success) return { status: "unknown" }
    const issue = parsed.data
    const url = `${repository}/issues/${issue.number}`
    if (issue.html_url.toLowerCase() !== url) return { status: "unknown" }
    return { status: "created", receipt: { number: issue.number, url, labeled: hasLabel(issue.labels, HARNESS_FEEDBACK_LABEL) } }
  } catch { return { status: "unknown" } }
}

/** Confirm the approval still describes the current issue before queuing work. */
export async function currentFeedbackApproval(
  repository: string, token: string | undefined, approval: FeedbackApproval,
): Promise<FeedbackLookup> {
  try {
    const response = await fetch(githubRequest(repository, token, `/${approval.issue.number}`))
    if (!response.ok) {
      await response.body?.cancel().catch(() => {})
      return lookupFailure(response)
    }
    const parsed = issueDetails.safeParse(await readBoundedJsonResponse(response, 64_000, 2_000))
    if (!parsed.success || !isApproved(parsed.data, repository)) return "stale"
    const { title, body, number } = approval.issue
    return parsed.data.title === title && parsed.data.body === body && parsed.data.number === number ? "active" : "stale"
  } catch { return { retryAfterMs: 2_000 } }
}

export type FeedbackLookup = "active" | "stale" | "unavailable" | { retryAfterMs: number; status?: number }

function lookupFailure(response: Response): FeedbackLookup {
  const { status, headers } = response
  if (status >= 500 || status === 408) return { retryAfterMs: Math.max(2_000, retryAfterSeconds(headers.get("retry-after"), 7_200) * 1_000), status }
  return rateLimitFailure(status, headers)
}

function rateLimitFailure(status: number, headers: Headers): FeedbackLookup {
  const after = headers.get("retry-after")
  const exhausted = headers.get("x-ratelimit-remaining") === "0"
  if (status !== 429 && !(status === 403 && (after || exhausted))) return "unavailable"
  const delay = retryDelay(headers, after, exhausted)
  return { retryAfterMs: Number.isFinite(delay) && delay > 0 ? delay : 60_000, status }
}

function retryDelay(headers: Headers, after: string | null, exhausted: boolean): number {
  const reset = exhausted ? Number(headers.get("x-ratelimit-reset")) * 1_000 - Date.now() : 0
  return Math.max(reset, after ? retryAfterSeconds(after, 7_200) * 1_000 : 0)
}
