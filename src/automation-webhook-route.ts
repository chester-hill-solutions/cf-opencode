import { automationWebhookRouteBackend as backend } from "./blood/api-automation-webhook-route"
import type {
  AutomationWebhookErrorKind,
  AutomationWebhookResponsePlan,
} from "./blood/api-automation-webhook-route"
import { bytesToHex } from "./control-auth"
import type { Env } from "./env"
import { verifyGitHubReviewSignature } from "./github-review-trigger"
import { readBoundedJsonResponse, readBoundedResponseBytes } from "./http-json"
import type { AgentRef } from "./tenancy"
import { conversationStub } from "./worker-routes"

const encoder = new TextEncoder()
const CONSTANTS = backend.automationWebhookRouteConstants()
export const webhookPrefix = CONSTANTS.prefix
export const webhookSettings = CONSTANTS.settingsPath
export const webhookIngest = CONSTANTS.ingestPath

export function webhookResponse(value: unknown, status = 200) {
  return Response.json(value, { status, headers: { "cache-control": CONSTANTS.cacheControl } })
}

function responsePlan(plan: AutomationWebhookResponsePlan) {
  return webhookResponse(plan.body, plan.status)
}

function errorResponse(kind: AutomationWebhookErrorKind) {
  return responsePlan(backend.automationWebhookErrorPlan(kind))
}

const unauthorized = () => errorResponse("unauthorized")
const unavailable = () => errorResponse("unavailable")

function forwardBody(fields: readonly string[], values: Record<string, unknown>) {
  const body: Record<string, unknown> = {}
  for (const field of fields) body[field] = values[field]
  return body
}

async function derive(master: string | undefined, purpose: "route" | "signature", path?: string) {
  const material = encoder.encode(master)
  const plan = backend.automationWebhookSigningPlan({ masterBytes: material.length, purpose, path: path ?? null })
  if (!plan.ok) throw new Error(plan.error)
  const key = await crypto.subtle.importKey(
    "raw", material, { name: "HMAC", hash: "SHA-256" }, false, ["sign"],
  )
  return crypto.subtle.sign("HMAC", key, encoder.encode(plan.message))
}

async function routingKey(master?: string) {
  return crypto.subtle.importKey("raw", await derive(master, "route"), "AES-GCM", false, ["encrypt", "decrypt"])
}

async function signingSecret(master: string | undefined, path: string) {
  return bytesToHex(new Uint8Array(await derive(master, "signature", path)))
}

/** The opaque, non-authorizing route contains only encrypted routing data. No secret is persisted. */
export async function webhookCredentials(master: string | undefined, conversation: string) {
  const iv = crypto.getRandomValues(new Uint8Array(12))
  const body = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, await routingKey(master), encoder.encode(conversation))
  const path = backend.automationWebhookCredentialPath(bytesToHex(iv), bytesToHex(new Uint8Array(body)))
  return { path, secret: await signingSecret(master, path) }
}

async function routingTarget(master: string | undefined, path: string) {
  const target = backend.automationWebhookRouteToken(path)
  if (!target.ok) return
  const bytes = Uint8Array.from(target.bytes)
  const iv = bytes.slice(0, 12)
  const plaintext = await crypto.subtle.decrypt({ name: "AES-GCM", iv }, await routingKey(master), bytes.slice(12))
  const key = new TextDecoder().decode(plaintext)
  return backend.automationWebhookSource(key, null) ? key : undefined
}

function proof(request: Request) {
  return backend.automationWebhookProof({
    stamp: request.headers.get(CONSTANTS.timestampHeader) ?? "",
    deliveryID: request.headers.get(CONSTANTS.deliveryHeader) ?? "",
    signature: request.headers.get(CONSTANTS.signatureHeader),
    now: Date.now(),
  })
}

async function verifiedBody(request: Request, master: string, path: string) {
  const headers = proof(request)
  if (!headers) return unauthorized()
  const raw = await readBoundedResponseBytes(
    new Response(request.body, { headers: request.headers }),
    CONSTANTS.maxBodyBytes,
    CONSTANTS.bodyReadTimeoutMs,
  ).catch(() => null)
  if (!raw) return errorResponse("tooLarge")
  const prefix = encoder.encode(backend.automationWebhookSignaturePrefix(headers.stamp, headers.deliveryID))
  const message = new Uint8Array(prefix.length + raw.length)
  message.set(prefix)
  message.set(raw, prefix.length)
  if (!await verifyGitHubReviewSignature(message, headers.signature, await signingSecret(master, path))) {
    return unauthorized()
  }
  const body = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(raw)
  return backend.automationWebhookPayload({ stamp: headers.stamp, deliveryID: headers.deliveryID, path, body })
}

/** Reject unverified traffic before looking up any tenant, agent or Durable Object. */
export async function webhookIngress(request: Request, env: Env, url: URL) {
  const master = env.VAULT_MASTER_KEY
  const gate = backend.automationWebhookIngressPlan({
    method: request.method,
    search: url.search,
    contentType: request.headers.get("content-type"),
    hasMaster: Boolean(master),
  })
  if (gate.kind === "response") return responsePlan(gate)
  const payload = await verifiedBody(request, master ?? "", url.pathname).catch(() => null)
  if (!payload) return errorResponse("input")
  if (payload instanceof Response) return payload
  const key = await routingTarget(master, url.pathname).catch(() => undefined)
  if (!key) return unauthorized()
  return forward(env, key, webhookIngest, payload)
}

/** Only the browser session boundary calls this path. The body cannot supply route or owner. */
export async function webhookManagement(request: Request, env: Env, agent: AgentRef, userID: string) {
  const pathname = new URL(request.url).pathname
  const plan = backend.automationWebhookManagementPlan({ pathname, agent, method: request.method })
  if (plan.kind === "response") return responsePlan(plan)
  if (plan.kind === "forward") {
    return forward(env, plan.key, plan.path, forwardBody(plan.fields, { userID }))
  }
  const input = await readBoundedJsonResponse(
    new Response(request.body),
    CONSTANTS.maxBodyBytes,
    CONSTANTS.bodyReadTimeoutMs,
  ).catch(() => null)
  const bodyPlan = backend.automationWebhookSettingsBodyPlan(input)
  if (bodyPlan.kind === "response") return responsePlan(bodyPlan)
  return forward(env, plan.key, bodyPlan.path, forwardBody(bodyPlan.fields, { userID, input }))
}

async function forward(env: Env, key: string, path: string, body: object) {
  try {
    return await conversationStub(env, key).fetch(CONSTANTS.conversationOrigin + path, {
      method: "POST", body: JSON.stringify(body),
    })
  } catch {
    return unavailable()
  }
}
