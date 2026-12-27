import type { Env } from "../env"
import { harnessFeedbackIntakeBackend as backend } from "../blood/api-harness-feedback-intake"
import type { HarnessFeedbackIntakeResponsePlanJson } from "../blood/api-harness-feedback-intake"
import { feedbackRepository } from "../harness-feedback-config"
import { FEEDBACK_REPORT_BYTES, feedbackReport, type HarnessFeedbackReport } from "../harness-feedback-contract"
import { createFeedbackIssue, feedbackFingerprint, type FeedbackIssueReceipt } from "../harness-feedback-github"
import { readBoundedJsonResponse } from "../http-json"

type ReportState = { status: "filing" } | { status: "filed"; issue: FeedbackIssueReceipt }

function intakeResponse(plan: HarnessFeedbackIntakeResponsePlanJson): Response {
  const headers: Record<string, string> = {}
  if (plan.allow !== null) headers.allow = plan.allow
  if (plan.cacheControl !== null) headers["cache-control"] = plan.cacheControl
  if (!plan.json) return new Response(null, { status: plan.status, headers })
  return Response.json(plan.body, { status: plan.status, headers })
}

/** The intake keeps a durable receipt across duplicate tool calls and lost responses. */
export async function receiveHarnessFeedback(request: Request, storage: DurableObjectStorage, env: Env): Promise<Response> {
  const repository = feedbackRepository(env)?.repository
  const token = env.HARNESS_FEEDBACK_GITHUB_TOKEN
  const availability = backend.harnessFeedbackIntakeAvailabilityGate({ repository: repository ?? null, token: token ?? null })
  if (availability.action === "reply") return intakeResponse(availability.response)
  const method = backend.harnessFeedbackIntakeMethodGate({ method: request.method })
  if (method.action === "reply") return intakeResponse(method.response)
  const report = feedbackReport(await readBoundedJsonResponse(new Response(request.body), FEEDBACK_REPORT_BYTES, 5_000).catch(() => undefined))
  if (!report) return intakeResponse(backend.harnessFeedbackIntakeInvalidReportPlan({}))
  return fileReport(storage, repository ?? "", token ?? "", report)
}

async function fileReport(storage: DurableObjectStorage, repository: string, token: string, report: HarnessFeedbackReport): Promise<Response> {
  const reference = await feedbackFingerprint(report)
  const key = backend.harnessFeedbackIntakeStorageKey({ repository, reference }).key
  const now = Date.now()
  const quotaKey = backend.harnessFeedbackIntakeConstants({}).quotaKey
  const claim = await storage.transaction(async txn => {
    const prior = await txn.get<ReportState>(key)
    const priorClaim = backend.harnessFeedbackIntakePriorClaim({ prior: prior ?? null, reference })
    if (priorClaim.done) return priorClaim.response
    const day = new Date(now).toISOString().slice(0, 10)
    const quota = await txn.get<{ day: string; count: number }>(quotaKey)
    const quotaClaim = backend.harnessFeedbackIntakeQuotaClaim({ key, quota: quota ?? null, day })
    if (quotaClaim.action === "new") await txn.put(quotaClaim.put)
    return quotaClaim.response
  })
  if (claim) return intakeResponse(claim)
  const write = await createFeedbackIssue(repository, token, report, reference)
  const plan = backend.harnessFeedbackIntakeWritePlan({ key, write, reference })
  if (plan.action === "store") {
    await storage.put(key, plan.record)
    return intakeResponse(plan.response)
  }
  if (plan.action === "delete") {
    await storage.delete(key)
    return intakeResponse(plan.response)
  }
  return intakeResponse(plan.response)
}
