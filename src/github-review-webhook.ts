/** Bounded public ingress for GitHub review-request deliveries. */

import { readBoundedResponseBytes } from "./http-json"
import { verifyGitHubReviewSignature, type GitHubReviewEvent } from "./github-review-trigger"
import { githubReviewWebhookBackend as backend } from "./blood/api-github-review-webhook"

const WEBHOOK = backend.githubReviewWebhookConstants()

export const GITHUB_REVIEW_DELIVERY_PATH = WEBHOOK.deliveryPath as "/github/review-delivery"

const { maxBodyBytes: MAX_BODY_BYTES, bodyReadTimeoutMs: BODY_READ_TIMEOUT_MS } = WEBHOOK
const encoder = new TextEncoder()

export type GitHubReviewDelivery = {
  ruleID: string
  deliveryID: string
  event: GitHubReviewEvent
}

/** Public GitHub webhook endpoint registered for one conversation/rule pair. */
export function githubReviewWebhookPath(key: string, ruleID: string): string {
  const plan = backend.githubReviewWebhookPath(key, ruleID)
  if (!plan.ok) throw new TypeError(plan.error)
  return plan.path
}

/** Derive a distinct webhook secret for a conversation and rule. */
export async function deriveGitHubReviewWebhookSecret(master: string, key: string, ruleID: string): Promise<string> {
  const plan = backend.githubReviewWebhookSecretPlan(master, key, ruleID)
  if (!plan.ok) throw new TypeError(plan.error)
  const cryptoKey = await crypto.subtle.importKey("raw", encoder.encode(master), { name: "HMAC", hash: "SHA-256" }, false, ["sign"])
  const message = encoder.encode(plan.message)
  const digest = new Uint8Array(await crypto.subtle.sign("HMAC", cryptoKey, message))
  return [...digest].map(byte => byte.toString(16).padStart(2, "0")).join("")
}

type WebhookDependencies = {
  master?: string
  forward(key: string, delivery: GitHubReviewDelivery): Promise<Response>
}

function generic(status: number): Response {
  return new Response(null, { status })
}

type AuthenticatedWebhook = { key: string; ruleID: string; body: Uint8Array }
type WebhookAuthInput = { route: { key: string; ruleID: string }; signature: string; master: string }

function validateWebhookRequest(request: Request, master: string | undefined): WebhookAuthInput | Response {
  const plan = backend.githubReviewWebhookRequestPlan({
    method: request.method,
    pathname: new URL(request.url).pathname,
    master: master ?? null,
    contentType: request.headers.get("content-type"),
    signature: request.headers.get("x-hub-signature-256"),
  })
  if (plan.kind === "response") return generic(plan.status)
  if (!master) return generic(503)
  return { route: { key: plan.key, ruleID: plan.ruleID }, signature: plan.signature, master }
}

async function authenticateWebhook(request: Request, master: string | undefined): Promise<AuthenticatedWebhook | Response> {
  const input = validateWebhookRequest(request, master)
  if (input instanceof Response) return input
  const body = await readBoundedResponseBytes(
    new Response(request.body, { headers: request.headers }), MAX_BODY_BYTES, BODY_READ_TIMEOUT_MS,
  ).catch(() => undefined)
  if (!body) return generic(400)
  const secret = await deriveGitHubReviewWebhookSecret(input.master, input.route.key, input.route.ruleID)
  if (!await verifyGitHubReviewSignature(body, input.signature, secret)) return generic(401)
  return { ...input.route, body }
}

async function normalizedDelivery(request: Request, authenticated: AuthenticatedWebhook): Promise<GitHubReviewDelivery | Response> {
  const deliveryID = request.headers.get("x-github-delivery") ?? ""
  const eventName = request.headers.get("x-github-event") ?? ""
  let bodyParsed = false
  let payload: unknown = null
  try {
    payload = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(authenticated.body))
    bodyParsed = true
  } catch {
    bodyParsed = false
  }
  const plan = backend.githubReviewWebhookDeliveryPlan({
    ruleID: authenticated.ruleID,
    deliveryID,
    eventName,
    bodyParsed,
    payload,
  })
  if (plan.kind === "response") return generic(plan.status)
  return plan.delivery
}

/** Verify raw bytes before decoding, normalize the allowlisted event, then forward. */
export async function handleGitHubReviewWebhook(request: Request, dependencies: WebhookDependencies): Promise<Response> {
  const authenticated = await authenticateWebhook(request, dependencies.master)
  if (authenticated instanceof Response) return authenticated
  const delivery = await normalizedDelivery(request, authenticated)
  if (delivery instanceof Response) return delivery

  try {
    const response = await dependencies.forward(authenticated.key, delivery)
    return generic(backend.githubReviewWebhookForwardStatus(response.ok))
  } catch {
    return generic(backend.githubReviewWebhookForwardStatus(false))
  }
}