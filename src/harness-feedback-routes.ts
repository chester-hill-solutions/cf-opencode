import { feedbackConfig } from "./blood/api-feedback-config.js"
import { feedbackPolicy as policy, feedbackRoutes as route } from "./blood/api-harness-feedback-routes.js"
import { timingSafeEqual } from "node:crypto"
import type { Env } from "./env.js"
import { verifyGitHubReviewSignature } from "./github-review-trigger.js"
import { feedbackRepository, feedbackReportToken, feedbackVerificationConfig } from "./harness-feedback-config.js"
import {
  FEEDBACK_REPORT_BYTES, HARNESS_FEEDBACK_ADMISSION_PATH, HARNESS_FEEDBACK_INTAKE_KEY, HARNESS_FEEDBACK_INTAKE_PATH,
} from "./harness-feedback-contract.js"
import { currentFeedbackApproval, feedbackApproval, type FeedbackApproval, type FeedbackLookup } from "./harness-feedback-github.js"
import { readBoundedResponseBytes } from "./http-json.js"
import { enforceRateLimit } from "./rate-limit.js"
import { conversationStub, settingsDo } from "./worker-routes.js"

// The shared control-auth helper writes both credentials into Wasm scratch.
const encoder = new TextEncoder()
function reportAuthorized(header: string | null, token: string): boolean {
  const candidate = encoder.encode(header ?? "")
  const expected = encoder.encode(`Bearer ${token}`)
  return candidate.length === expected.length && timingSafeEqual(candidate, expected)
}

const empty = (status: number) => new Response(null, { status })
const jsonRequest = (body: unknown, method = "POST") => ({
  method, headers: { "content-type": "application/json" }, body: JSON.stringify(body),
})

export async function harnessFeedbackRoute(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  const status = route.method(request.method)
  if (status) return new Response(null, { status, headers: { allow: "POST" } })
  const media = route.media(request.headers.get("content-type"))
  if (media) return empty(media)
  return route.webhook(new URL(request.url).pathname) ? webhook(request, env, ctx) : fileReport(request, env)
}

function readBody(request: Request, maxBytes: number) {
  const response = new Response(request.body, { headers: request.headers })
  return readBoundedResponseBytes(response, maxBytes, policy.timeoutMs).catch(() => undefined)
}

async function fileReport(request: Request, env: Env): Promise<Response> {
  const token = feedbackReportToken(env)
  const repository = Boolean(token && feedbackRepository(env))
  if (!feedbackConfig.ready(repository, repository && Boolean(env.HARNESS_FEEDBACK_GITHUB_TOKEN), Boolean(token)) || !token) return empty(policy.disabled)
  const auth = route.auth(reportAuthorized(request.headers.get("authorization"), token))
  if (auth) return empty(auth)
  const limit = await enforceRateLimit(env.API_RATE_LIMIT, request, "harness-feedback", { kind: "feedback" })
  if (limit) return limit
  const bytes = await readBody(request, FEEDBACK_REPORT_BYTES)
  if (!bytes) return empty(policy.invalidBody)
  return conversationStub(env, HARNESS_FEEDBACK_INTAKE_KEY).fetch(`https://conversation${HARNESS_FEEDBACK_INTAKE_PATH}`, {
    method: "POST", headers: { "content-type": "application/json" }, body: new Uint8Array(bytes),
  })
}

async function webhook(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  const secret = env.HARNESS_FEEDBACK_WEBHOOK_SECRET
  const config = feedbackVerificationConfig(env)
  if (!route.ready(secret?.length ?? 0, Boolean(config)) || !secret || !config) return empty(policy.disabled)
  const payload = await verifiedPayload(request, secret)
  if (payload instanceof Response) return payload
  const event = feedbackApproval(payload, config.repository)
  if (!event) return empty(policy.ignored)
  return approveFeedback(env, ctx, config, event)
}

async function approveFeedback(env: Env, ctx: ExecutionContext, config: { repository: string; baseBranch: string; token?: string }, event: FeedbackApproval): Promise<Response> {
  const { token, ...scope } = config
  const { key, workingBranch } = route.target(event.repositoryID, event.issue.number)
  const conversation = conversationStub(env, key)
  const previous = await conversation.fetch(`https://conversation${HARNESS_FEEDBACK_ADMISSION_PATH}`)
  if (!route.needsLookup(previous.status)) return previous
  await previous.body?.cancel().catch(() => {})
  const lookup = await currentFeedbackApproval(config.repository, token, event)
  const plan = route.queue(lookup)
  if (plan.status) return empty(plan.status)
  const selection = { ...scope, workingBranch }
  const delivery = { ...event, selection }
  const admitted = await queueFeedbackWork(conversation, delivery, lookup, plan.path)
  if (route.register(admitted.status)) ctx.waitUntil(settingsDo(env, "/conversations", { key }).catch(() => undefined))
  return admitted
}

async function verifiedPayload(request: Request, secret: string): Promise<unknown> {
  const signature = request.headers.get("x-hub-signature-256")
  if (!signature || !/^sha256=[a-f0-9]{64}$/.test(signature)) return empty(route.auth(false))
  const body = await readBody(request, policy.webhookBytes)
  if (!body) return empty(policy.invalidBody)
  const auth = route.auth(await verifyGitHubReviewSignature(body, signature, secret))
  if (auth) return empty(auth)
  const status = route.event(request.headers.get("x-github-event"))
  if (status) return empty(status)
  try { return JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(body)) as unknown } catch { return empty(policy.invalidBody) }
}

async function queueFeedbackWork(conversation: ReturnType<typeof conversationStub>, delivery: FeedbackApproval & { selection: { repository: string; baseBranch: string; workingBranch: string } }, lookup: FeedbackLookup, path: string): Promise<Response> {
  const selected = await conversation.fetch("https://conversation/workspace/repository", jsonRequest(delivery.selection, "PUT"))
  const status = route.selection(selected.ok, selected.status)
  if (status) return empty(status)
  await selected.body?.cancel().catch(() => {})
  const body = typeof lookup === "object" ? { ...delivery, ...lookup } : delivery
  return conversation.fetch(`https://conversation${path}`, jsonRequest(body))
}
