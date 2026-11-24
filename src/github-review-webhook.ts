/** Bounded public ingress for GitHub review-request deliveries. */

import { KEY_PATTERN, safeDecode } from "./conversation-key"
import { readBoundedResponseBytes } from "./http-json"
import {
  parseGitHubReviewEvent,
  verifyGitHubReviewSignature,
  type GitHubReviewEvent,
} from "./github-review-trigger"

export const GITHUB_REVIEW_DELIVERY_PATH = "/github/review-delivery"

const MAX_BODY_BYTES = 1024 * 1024
const BODY_READ_TIMEOUT_MS = 5_000
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const encoder = new TextEncoder()

export type GitHubReviewDelivery = {
  ruleID: string
  deliveryID: string
  event: GitHubReviewEvent
}

/** Public GitHub webhook endpoint registered for one conversation/rule pair. */
export function githubReviewWebhookPath(key: string, ruleID: string): string {
  if (!KEY_PATTERN.test(key) || !UUID.test(ruleID)) throw new TypeError("Invalid GitHub review webhook route")
  return `/api/webhooks/github/${encodeURIComponent(key)}/${encodeURIComponent(ruleID)}`
}

/** Derive a distinct webhook secret for a conversation and rule. */
export async function deriveGitHubReviewWebhookSecret(master: string, key: string, ruleID: string): Promise<string> {
  if (encoder.encode(master).byteLength < 32) throw new TypeError("GitHub review webhook master must be at least 32 bytes")
  if (!KEY_PATTERN.test(key) || !UUID.test(ruleID)) throw new TypeError("Invalid GitHub review webhook identity")
  const cryptoKey = await crypto.subtle.importKey("raw", encoder.encode(master), { name: "HMAC", hash: "SHA-256" }, false, ["sign"])
  const message = encoder.encode(`cf-opencode:github-review-webhook:v1\0${key}\0${ruleID.toLowerCase()}`)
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

function routeIdentity(request: Request): { key: string; ruleID: string } | null {
  const segments = new URL(request.url).pathname.split("/")
  if (!isWebhookRoute(segments)) return null
  const key = safeDecode(segments[4] ?? "")
  const ruleID = safeDecode(segments[5] ?? "")
  if (!key || !ruleID || !validRouteIdentity(key, ruleID, segments[4] ?? "", segments[5] ?? "")) return null
  return { key, ruleID }
}

function isWebhookRoute(segments: string[]): boolean {
  return segments.length === 6 && segments[1] === "api" && segments[2] === "webhooks" && segments[3] === "github"
}

function validRouteIdentity(key: string, ruleID: string, encodedKey: string, encodedRuleID: string): boolean {
  // Require one canonical encoding, preventing encoded slashes and aliases.
  return KEY_PATTERN.test(key) && UUID.test(ruleID) &&
    encodeURIComponent(key) === encodedKey && encodeURIComponent(ruleID) === encodedRuleID
}

type AuthenticatedWebhook = { key: string; ruleID: string; body: Uint8Array }
type WebhookAuthInput = { route: { key: string; ruleID: string }; signature: string; master: string }

function validateWebhookRequest(request: Request, master: string | undefined): WebhookAuthInput | Response {
  if (request.method !== "POST") return generic(405)
  const route = routeIdentity(request)
  if (!route) return generic(404)
  if (!master || encoder.encode(master).byteLength < 32) return generic(503)
  const contentType = request.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase()
  if (contentType !== "application/json") return generic(400)
  const signature = request.headers.get("x-hub-signature-256")
  if (!validSignatureHeader(signature)) return generic(401)
  return { route, signature, master }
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

function validSignatureHeader(signature: string | null): signature is string {
  return Boolean(signature?.startsWith("sha256=") && signature.length === 71)
}

async function normalizedDelivery(request: Request, authenticated: AuthenticatedWebhook): Promise<GitHubReviewDelivery | Response> {
  const deliveryID = request.headers.get("x-github-delivery") ?? ""
  const eventName = request.headers.get("x-github-event") ?? ""
  if (!UUID.test(deliveryID) || !eventName) return generic(400)
  let payload: unknown
  try {
    payload = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(authenticated.body))
  } catch {
    return generic(400)
  }
  if (eventName === "ping" || eventName !== "pull_request") return new Response(null, { status: 204 })
  const parsed = parseGitHubReviewEvent(payload)
  if (parsed.ok) return { ruleID: authenticated.ruleID, deliveryID, event: parsed.event }
  return isReviewRequested(payload) ? generic(400) : new Response(null, { status: 204 })
}

function isReviewRequested(payload: unknown): boolean {
  return typeof payload === "object" && payload !== null && !Array.isArray(payload) &&
    (payload as Record<string, unknown>).action === "review_requested"
}

/** Verify raw bytes before decoding, normalize the allowlisted event, then forward. */
export async function handleGitHubReviewWebhook(request: Request, dependencies: WebhookDependencies): Promise<Response> {
  const authenticated = await authenticateWebhook(request, dependencies.master)
  if (authenticated instanceof Response) return authenticated
  const delivery = await normalizedDelivery(request, authenticated)
  if (delivery instanceof Response) return delivery

  try {
    const response = await dependencies.forward(authenticated.key, delivery)
    return response.ok ? new Response(null, { status: 202 }) : generic(503)
  } catch {
    return generic(503)
  }
}
