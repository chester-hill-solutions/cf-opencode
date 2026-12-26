import { feedbackGithub, githubPolicy } from "./blood/api-feedback-github.js"
import { baseBackend } from "./blood/api-base.js"
import { HARNESS_FEEDBACK_LABEL, HARNESS_FEEDBACK_READY, type HarnessFeedbackReport } from "./harness-feedback-contract.js"
import { readBoundedJsonResponse } from "./http-json.js"
import { retryAfterSeconds } from "./backoff.js"
import { z } from "zod"

const issueLabels = z.array(z.object({ name: z.string() })).max(githubPolicy.maxLabels)
const issueNumber = z.number().int().positive().safe()
const issueLink = z.object({ number: issueNumber, html_url: z.string(), labels: issueLabels })
const issueDetails = issueLink.extend({ title: z.string().max(githubPolicy.maxTitle), body: z.string().max(githubPolicy.maxBody), state: z.literal("open"), pull_request: z.never().optional() })
const labeledIssue = z.object({
  action: z.literal("labeled"), label: z.object({ name: z.literal(HARNESS_FEEDBACK_READY) }),
  sender: z.object({ type: z.literal("User") }),
  repository: z.object({ full_name: z.string(), id: issueNumber }), issue: issueDetails,
})

export type FeedbackIssue = z.infer<typeof issueDetails>
export type FeedbackApproval = { repositoryID: number; issue: FeedbackIssue }
export type FeedbackIssueReceipt = { number: number; url: string; labeled: boolean }

function hasLabel(labels: FeedbackIssue["labels"], name: string): boolean {
  return labels.some(label => label.name === name)
}

function isApproved(issue: FeedbackIssue, repository: string, source = true): boolean {
  return feedbackGithub.approved(issue.body, {
    source, link: issue.html_url.toLowerCase() === `${repository}/issues/${issue.number}`,
    labeled: hasLabel(issue.labels, HARNESS_FEEDBACK_LABEL), ready: hasLabel(issue.labels, HARNESS_FEEDBACK_READY),
  })
}

/** The approval event names one open issue on the configured repository. */
export function feedbackApproval(value: unknown, repository: string): FeedbackApproval | undefined {
  const parsed = labeledIssue.safeParse(value)
  if (!parsed.success) return
  const { repository: source, issue } = parsed.data
  if (!isApproved(issue, repository, `https://github.com/${source.full_name.toLowerCase()}` === repository)) return
  return { repositoryID: source.id, issue }
}

export async function feedbackFingerprint(report: HarnessFeedbackReport): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(report)))
  return baseBackend.bytesToHex(new Uint8Array(digest))
}

function issueBody(report: HarnessFeedbackReport, fingerprint: string): string {
  const description = report.description.split(/\r?\n/).map(line => `${githubPolicy.indent}${line}`).join("\n")
  return `${githubPolicy.marker}${fingerprint} -->\n\n${githubPolicy.category}${report.category}\n\n${description}\n`
}

export type IssueWrite = { status: "created"; receipt: FeedbackIssueReceipt } | { status: "rejected" | "unknown" }

function githubRequest(repository: string, token: string | undefined, path: string, body?: unknown): Request {
  return new Request(`${githubPolicy.origin}/repos/${new URL(repository).pathname.slice(1)}/issues${path}`, {
    headers: { accept: githubPolicy.accept, ...(token ? { authorization: `Bearer ${token}` } : {}),
      "user-agent": githubPolicy.agent, "x-github-api-version": githubPolicy.version,
      ...(body === undefined ? {} : { "content-type": "application/json" }) },
    redirect: "manual", signal: AbortSignal.timeout(body === undefined ? githubPolicy.readMs : githubPolicy.writeMs),
    ...(body === undefined ? {} : { method: "POST", body: JSON.stringify(body) }),
  })
}

export async function createFeedbackIssue(
  repository: string, token: string, report: HarnessFeedbackReport, fingerprint: string,
): Promise<IssueWrite> {
  try {
    const response = await fetch(githubRequest(repository, token, "", {
      title: `${githubPolicy.title}${report.title.replaceAll("@", githubPolicy.mention)}`,
      body: issueBody(report, fingerprint), labels: [HARNESS_FEEDBACK_LABEL],
    }))
    if (feedbackGithub.write(response.status) !== "read") {
      await response.body?.cancel().catch(() => {})
      return { status: feedbackGithub.write(response.status) === "rejected" ? "rejected" : "unknown" }
    }
    const parsed = issueLink.safeParse(await readBoundedJsonResponse(response, githubPolicy.maxBytes, githubPolicy.writeMs))
    if (!parsed.success) return { status: "unknown" }
    const issue = parsed.data
    const url = `${repository}/issues/${issue.number}`
    const labeled = feedbackGithub.receipt(issue.html_url.toLowerCase() === url, hasLabel(issue.labels, HARNESS_FEEDBACK_LABEL))
    if (labeled === undefined) return { status: "unknown" }
    return { status: "created", receipt: { number: issue.number, url, labeled } }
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
    const parsed = issueDetails.safeParse(await readBoundedJsonResponse(response, githubPolicy.maxBytes, githubPolicy.bodyMs))
    if (!parsed.success || !isApproved(parsed.data, repository)) return "stale"
    const { title, body, number } = approval.issue
    return feedbackGithub.current(parsed.data.title === title, parsed.data.body === body, parsed.data.number === number) ? "active" : "stale"
  } catch { return { retryAfterMs: feedbackGithub.delay(false, 0) } }
}

export type FeedbackLookup = "active" | "stale" | "unavailable" | { retryAfterMs: number; status?: number }

function lookupFailure(response: Response): FeedbackLookup {
  const { status, headers } = response
  const transient = feedbackGithub.transient(status)
  const after = headers.get("retry-after")
  if (transient) return { retryAfterMs: feedbackGithub.delay(false, retryAfterSeconds(after, githubPolicy.maxAfter)), status }
  const exhausted = headers.get("x-ratelimit-remaining") === "0"
  if (!feedbackGithub.limited(status, after, exhausted)) return "unavailable"
  const reset = exhausted ? Number(headers.get("x-ratelimit-reset")) * 1_000 - Date.now() : 0
  return { retryAfterMs: feedbackGithub.delay(true, after ? retryAfterSeconds(after, githubPolicy.maxAfter) : 0, reset), status }
}
