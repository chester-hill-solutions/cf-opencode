import { bearerAuthorized } from "./control-auth"
import type { Env } from "./env"
import { verifyGitHubReviewSignature } from "./github-review-trigger"
import { feedbackRepository, feedbackReportToken, feedbackVerificationConfig } from "./harness-feedback-config"
import {
  FEEDBACK_REPORT_BYTES, HARNESS_FEEDBACK_ADMISSION_PATH, HARNESS_FEEDBACK_DEFER_PATH, HARNESS_FEEDBACK_INTAKE_KEY, HARNESS_FEEDBACK_INTAKE_PATH,
  HARNESS_FEEDBACK_WEBHOOK_PATH, HARNESS_FEEDBACK_WORK_PREFIX,
} from "./harness-feedback-contract"
import { currentFeedbackApproval, feedbackApproval, type FeedbackApproval, type FeedbackLookup } from "./harness-feedback-github"
import { readBoundedResponseBytes } from "./http-json"
import { enforceRateLimit } from "./rate-limit"
import { conversationStub, settingsDo } from "./worker-routes"

const empty = (status: number) => new Response(null, { status })
const jsonRequest = (body: unknown, method = "POST") => ({
  method, headers: { "content-type": "application/json" }, body: JSON.stringify(body),
})

export async function harnessFeedbackRoute(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  if (request.method !== "POST") return new Response(null, { status: 405, headers: { allow: "POST" } })
  if (request.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase() !== "application/json") return empty(415)
  return new URL(request.url).pathname === HARNESS_FEEDBACK_WEBHOOK_PATH ? webhook(request, env, ctx) : fileReport(request, env)
}

async function fileReport(request: Request, env: Env): Promise<Response> {
  const token = feedbackReportToken(env)
  if (!token || !feedbackRepository(env) || !env.HARNESS_FEEDBACK_GITHUB_TOKEN) return empty(503)
  if (!bearerAuthorized(request.headers.get("authorization"), token)) return empty(401)
  const limit = await enforceRateLimit(env.API_RATE_LIMIT, request, "harness-feedback", { kind: "feedback" })
  if (limit) return limit
  const bytes = await readBoundedResponseBytes(new Response(request.body, { headers: request.headers }), FEEDBACK_REPORT_BYTES, 5_000).catch(() => undefined)
  if (!bytes) return empty(400)
  return conversationStub(env, HARNESS_FEEDBACK_INTAKE_KEY).fetch(`https://conversation${HARNESS_FEEDBACK_INTAKE_PATH}`, {
    method: "POST", headers: { "content-type": "application/json" }, body: new Uint8Array(bytes),
  })
}

async function webhook(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  const secret = env.HARNESS_FEEDBACK_WEBHOOK_SECRET
  const config = feedbackVerificationConfig(env)
  if (!secret || secret.length < 32 || !config) return empty(503)
  const payload = await verifiedPayload(request, secret)
  if (payload instanceof Response) return payload
  const event = feedbackApproval(payload, config.repository)
  if (!event) return empty(204)
  return approveFeedback(env, ctx, config, event)
}

async function approveFeedback(env: Env, ctx: ExecutionContext, config: { repository: string; baseBranch: string; token?: string }, event: FeedbackApproval): Promise<Response> {
  const { token, ...scope } = config
  const key = `${HARNESS_FEEDBACK_WORK_PREFIX}${event.repositoryID}:${event.issue.number}`
  const conversation = conversationStub(env, key)
  const previous = await conversation.fetch(`https://conversation${HARNESS_FEEDBACK_ADMISSION_PATH}`)
  if (previous.status !== 404) return previous
  await previous.body?.cancel().catch(() => {})
  const lookup = await currentFeedbackApproval(config.repository, token, event)
  if (lookup === "stale") return empty(204)
  if (lookup === "unavailable") return empty(503)
  const selection = { ...scope, workingBranch: `aboiteau/feedback-${event.issue.number}` }
  const delivery = { ...event, selection }
  const admitted = await queueFeedbackWork(conversation, delivery, lookup)
  if (admitted.ok) ctx.waitUntil(settingsDo(env, "/conversations", { key }).catch(() => undefined))
  return admitted
}

async function verifiedPayload(request: Request, secret: string): Promise<unknown> {
  const signature = request.headers.get("x-hub-signature-256")
  if (!signature || !/^sha256=[a-f0-9]{64}$/.test(signature)) return empty(401)
  const body = await readBoundedResponseBytes(new Response(request.body, { headers: request.headers }), 256_000, 5_000).catch(() => undefined)
  if (!body) return empty(400)
  if (!await verifyGitHubReviewSignature(body, signature, secret)) return empty(401)
  if (request.headers.get("x-github-event") !== "issues") return empty(204)
  try { return JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(body)) as unknown } catch { return empty(400) }
}

async function queueFeedbackWork(conversation: ReturnType<typeof conversationStub>, delivery: FeedbackApproval & { selection: { repository: string; baseBranch: string; workingBranch: string } }, lookup: Exclude<FeedbackLookup, "stale" | "unavailable">): Promise<Response> {
  const selected = await conversation.fetch("https://conversation/workspace/repository", jsonRequest(delivery.selection, "PUT"))
  if (!selected.ok) return empty(selected.status === 409 ? 409 : 503)
  await selected.body?.cancel().catch(() => {})
  return lookup === "active"
    ? conversation.fetch(`https://conversation${HARNESS_FEEDBACK_ADMISSION_PATH}`, jsonRequest(delivery))
    : conversation.fetch(`https://conversation${HARNESS_FEEDBACK_DEFER_PATH}`, jsonRequest({ ...delivery, ...lookup }))
}
