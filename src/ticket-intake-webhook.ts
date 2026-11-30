/** Bounded public ingress for GitHub `issues.opened` deliveries. */

import { readBoundedResponseBytes } from "./http-json"
import { verifyGitHubReviewSignature } from "./github-review-trigger"
import { parseTicketIntake, type TicketIntake } from "./ticket-intake"

const MAX_BODY_BYTES = 2 * 1024 * 1024
const BODY_READ_TIMEOUT_MS = 5_000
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
  if (encoder.encode(master).byteLength < 32) throw new TypeError("Ticket webhook master must be at least 32 bytes")
  const key = await crypto.subtle.importKey("raw", encoder.encode(master), { name: "HMAC", hash: "SHA-256" }, false, ["sign"])
  const message = encoder.encode(`aboiteau:ticket-intake:v1\0${repository.toLowerCase()}`)
  const digest = new Uint8Array(await crypto.subtle.sign("HMAC", key, message))
  return [...digest].map(byte => byte.toString(16).padStart(2, "0")).join("")
}

const empty = (status: number) => new Response(null, { status })

function signatureHeader(value: string | null): value is string {
  return Boolean(value?.startsWith("sha256=") && value.length === 71)
}

function requestProblem(request: Request): Response | undefined {
  if (request.method !== "POST") return empty(405)
  if (request.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase() !== "application/json") return empty(400)
  return signatureHeader(request.headers.get("x-hub-signature-256")) ? undefined : empty(401)
}

async function authenticate(request: Request, ports: TicketWebhookPorts): Promise<Uint8Array | Response> {
  if (!ports.master || encoder.encode(ports.master).byteLength < 32 || !ports.repository) return empty(503)
  const problem = requestProblem(request)
  if (problem) return problem
  const signature = request.headers.get("x-hub-signature-256") ?? ""
  const body = await readBoundedResponseBytes(
    new Response(request.body, { headers: request.headers }), MAX_BODY_BYTES, BODY_READ_TIMEOUT_MS,
  ).catch(() => undefined)
  if (!body) return empty(400)
  const secret = await deriveTicketWebhookSecret(ports.master, ports.repository)
  return await verifyGitHubReviewSignature(body, signature, secret) ? body : empty(401)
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
  if (!ports.repository) return empty(503)
  const event = request.headers.get("x-github-event")
  if (event === "ping") return empty(204)
  if (event !== "issues") return empty(204)
  const intake = parseTicketIntake(decoded(body), ports.repository)
  if (!intake) {
    // A delivery for another repository or another action is not an error.
    return empty(204)
  }
  try {
    const response = await ports.forward(intake)
    return response.ok ? empty(202) : empty(503)
  } catch { return empty(503) }
}
