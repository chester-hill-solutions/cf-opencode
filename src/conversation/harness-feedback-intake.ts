import type { Env } from "../env"
import { feedbackRepository } from "../harness-feedback-config"
import { FEEDBACK_REPORT_BYTES, feedbackReport, type HarnessFeedbackReport } from "../harness-feedback-contract"
import { createFeedbackIssue, feedbackFingerprint, type FeedbackIssueReceipt } from "../harness-feedback-github"
import { readBoundedJsonResponse } from "../http-json"

const DAILY_ISSUE_LIMIT = 10
const QUOTA_KEY = "harnessFeedbackDailyQuota"
type ReportState = { status: "filing" } | { status: "filed"; issue: FeedbackIssueReceipt }
type ReportClaim = ReportState | "new" | "daily-limit"

function claimReport(storage: DurableObjectStorage, key: string, now: number): Promise<ReportClaim> {
  return storage.transaction(async txn => {
    const prior = await txn.get<ReportState>(key)
    if (prior) return prior
    const day = new Date(now).toISOString().slice(0, 10)
    const quota = await txn.get<{ day: string; count: number }>(QUOTA_KEY)
    const used = quota?.day === day ? quota.count : 0
    if (used >= DAILY_ISSUE_LIMIT) return "daily-limit"
    await txn.put({ [QUOTA_KEY]: { day, count: used + 1 }, [key]: { status: "filing" } })
    return "new"
  })
}

const out = (value: unknown, status: number) => Response.json(value, { status, headers: { "cache-control": "no-store" } })

function unconfirmed(reference: string): Response {
  return out({ error: "The issue write is pending or unconfirmed. Use the reference to locate it in GitHub.", reference }, 409)
}

/** The intake keeps a durable receipt across duplicate tool calls and lost responses. */
export async function receiveHarnessFeedback(request: Request, storage: DurableObjectStorage, env: Env): Promise<Response> {
  const repository = feedbackRepository(env)?.repository
  const token = env.HARNESS_FEEDBACK_GITHUB_TOKEN
  if (!repository || !token) return out({ error: "Harness feedback is unavailable." }, 503)
  if (request.method !== "POST") return new Response(null, { status: 405, headers: { allow: "POST" } })
  const report = feedbackReport(await readBoundedJsonResponse(new Response(request.body), FEEDBACK_REPORT_BYTES, 5_000).catch(() => undefined))
  if (!report) return out({ error: "Invalid harness feedback report." }, 400)
  return fileReport(storage, repository, token, report)
}

async function fileReport(storage: DurableObjectStorage, repository: string, token: string, report: HarnessFeedbackReport): Promise<Response> {
  const reference = await feedbackFingerprint(report)
  const key = `harnessFeedbackIssue:${repository}:${reference}`
  const claim = await claimReport(storage, key, Date.now())
  if (claim === "daily-limit") return out({ error: "The daily harness feedback limit has been reached." }, 429)
  if (claim !== "new") return claim.status === "filed" ? out({ issue: claim.issue, reference, replayed: true }, 200) : unconfirmed(reference)

  const write = await createFeedbackIssue(repository, token, report, reference)
  switch (write.status) {
    case "created":
      await storage.put(key, { status: "filed", issue: write.receipt } satisfies ReportState)
      return out({ issue: write.receipt, reference }, 201)
    case "rejected":
      await storage.delete(key)
      return out({ error: "GitHub declined the report.", reference }, 502)
    case "unknown": return unconfirmed(reference)
  }
}
