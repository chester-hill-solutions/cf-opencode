/** Bounded public ingress for GitHub `issues.opened` deliveries. */

import { ticketIntakeBackend } from "./blood/api-ticket-intake"
import { githubReviewWebhookBackend } from "./blood/api-github-review-webhook"
import { readBoundedResponseBytes } from "./http-json"
import { verifyGitHubReviewSignature } from "./github-review-trigger"
import { parseTicketIntake, type TicketIntake } from "./ticket-intake"

const policy = ticketIntakeBackend.ticketWebhookPolicy()
const { bodyReadTimeoutMs } = githubReviewWebhookBackend.githubReviewWebhookConstants()
const encoder = new TextEncoder()

export type TicketDelivery = { intake: TicketIntake }

export interface TicketWebhookPorts {
  /** HMAC master secret; the per-repository secret is derived from it. */
  master?: string
  repository?: string
  forward(intake: TicketIntake): Promise<Response>
}

/** A distinct webhook secret per allowlisted repository keeps one leak local. */
export async function deriveTicketWebhookSecret(master: string, repository: string): Promise<string> {
  if (encoder.encode(master).byteLength < policy.minMaster) throw new TypeError(policy.masterError)
  const key = await crypto.subtle.importKey("raw", encoder.encode(master), { name: "HMAC", hash: "SHA-256" }, false, ["sign"])
  const message = encoder.encode(`${policy.domain}\0${repository.toLowerCase()}`)
  const digest = new Uint8Array(await crypto.subtle.sign("HMAC", key, message))
  return [...digest].map(byte => byte.toString(16).padStart(2, "0")).join("")
}

const empty = (status: number) => new Response(null, { status })

function requestProblem(request: Request): Response | undefined {
  if (request.method !== policy.method) return empty(policy.badMethod)
  if (!githubReviewWebhookBackend.githubReviewWebhookContentTypeValid(request.headers.get("content-type"))) return empty(policy.invalid)
  return githubReviewWebhookBackend.githubReviewWebhookSignatureValid(request.headers.get("x-hub-signature-256")) ? undefined : empty(policy.unauthorized)
}

async function authenticate(request: Request, ports: TicketWebhookPorts): Promise<Uint8Array | Response> {
  if (!ports.master || encoder.encode(ports.master).byteLength < policy.minMaster || !ports.repository) return empty(policy.unavailable)
  const problem = requestProblem(request)
  if (problem) return problem
  const signature = request.headers.get("x-hub-signature-256") ?? ""
  const body = await readBoundedResponseBytes(
    new Response(request.body, { headers: request.headers }), policy.limit, bodyReadTimeoutMs,
  ).catch(() => undefined)
  if (!body) return empty(policy.invalid)
  const secret = await deriveTicketWebhookSecret(ports.master, ports.repository)
  return await verifyGitHubReviewSignature(body, signature, secret) ? body : empty(policy.unauthorized)
}

function decoded(body: Uint8Array): unknown | undefined {
  try {
    return JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(body))
  } catch { return undefined }
}

/** Verify raw bytes before decoding, then admit at most one triage per issue. */
export async function handleTicketWebhook(request: Request, ports: TicketWebhookPorts): Promise<Response> {
  const body = await authenticate(request, ports)
  if (body instanceof Response) return body
  if (!ports.repository) return empty(policy.unavailable)
  const event = request.headers.get("x-github-event")
  if (event !== policy.event) return empty(policy.ignored)
  const intake = parseTicketIntake(decoded(body), ports.repository)
  if (!intake) {
    // A delivery for another repository or another action is not an error.
    return empty(policy.ignored)
  }
  try {
    const response = await ports.forward(intake)
    return empty(githubReviewWebhookBackend.githubReviewWebhookForwardStatus(Boolean(response.ok)))
  } catch { return empty(policy.unavailable) }
}
