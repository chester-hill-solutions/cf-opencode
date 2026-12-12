import { automationSource } from "./automation-index"
import { bytesToHex } from "./control-auth"
import { safeDecode } from "./conversation-key"
import type { Env } from "./env"
import { verifyGitHubReviewSignature } from "./github-review-trigger"
import { readBoundedJsonResponse, readBoundedResponseBytes } from "./http-json"
import type { AgentRef } from "./tenancy"
import { conversationStub } from "./worker-routes"

const encoder = new TextEncoder()
const limit = 65_536
export const webhookPrefix = "/api/automations/webhooks/"
export const webhookSettings = "/automation-webhook-settings"
export const webhookIngest = "/automation-webhook-ingest"

export function webhookResponse(value: unknown, status = 200) {
  return Response.json(value, { status, headers: { "cache-control": "private, no-store" } })
}
const unauthorized = () => webhookResponse({ error: "Invalid webhook credentials." }, 401)
const unavailable = () => webhookResponse({ error: "Webhook unavailable." }, 503)

async function derive(master: string | undefined, domain: string) {
  if (!master || encoder.encode(master).length < 32) throw new Error("Webhook signing unavailable")
  const key = await crypto.subtle.importKey("raw", encoder.encode(master), { name: "HMAC", hash: "SHA-256" }, false, ["sign"])
  const message = encoder.encode("aboiteau:automation-webhook:v1\0" + domain)
  return crypto.subtle.sign("HMAC", key, message)
}

async function routingKey(master?: string) {
  return crypto.subtle.importKey("raw", await derive(master, "route"), "AES-GCM", false, ["encrypt", "decrypt"])
}

async function signingSecret(master: string | undefined, path: string) {
  return bytesToHex(new Uint8Array(await derive(master, "signature:" + path)))
}

/** The opaque, non-authorizing route contains only encrypted routing data. No secret is persisted. */
export async function webhookCredentials(master: string | undefined, conversation: string) {
  const iv = crypto.getRandomValues(new Uint8Array(12))
  const body = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, await routingKey(master), encoder.encode(conversation))
  const path = webhookPrefix + bytesToHex(iv) + bytesToHex(new Uint8Array(body))
  return { path, secret: await signingSecret(master, path) }
}

async function routingTarget(master: string | undefined, path: string) {
  const token = path.slice(webhookPrefix.length)
  if (!/^(?:[a-f0-9]{2}){29,284}$/.test(token)) return
  const bytes = Uint8Array.from(token.match(/../g) ?? [], pair => Number.parseInt(pair, 16))
  const iv = bytes.slice(0, 12)
  const plaintext = await crypto.subtle.decrypt({ name: "AES-GCM", iv }, await routingKey(master), bytes.slice(12))
  const key = new TextDecoder().decode(plaintext)
  return automationSource(key) ? key : undefined
}

function proof(request: Request) {
  const stamp = request.headers.get("x-aboiteau-timestamp") ?? ""
  const deliveryID = request.headers.get("x-aboiteau-delivery") ?? ""
  const signature = request.headers.get("x-aboiteau-signature")
  if (!/^\d{10}$/.test(stamp) || Math.abs(Date.now() - Number(stamp) * 1000) > 300_000) return
  if (!signature || !/^[a-zA-Z0-9_.:-]{1,128}$/.test(deliveryID)) return
  return { stamp, deliveryID, signature }
}

async function verifiedBody(request: Request, master: string, path: string) {
  const headers = proof(request)
  if (!headers) return unauthorized()
  const raw = await readBoundedResponseBytes(new Response(request.body, { headers: request.headers }), limit, 5000).catch(() => null)
  if (!raw) return webhookResponse({ error: "Expected JSON up to 64 KiB." }, 413)
  const prefix = encoder.encode(headers.stamp + "." + headers.deliveryID + ".")
  const message = new Uint8Array(prefix.length + raw.length)
  message.set(prefix)
  message.set(raw, prefix.length)
  if (!await verifyGitHubReviewSignature(message, headers.signature, await signingSecret(master, path))) return unauthorized()
  const body = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(raw)
  return { body, deliveryID: headers.deliveryID, path, timestamp: Number(headers.stamp) * 1000 }
}

/** Reject unverified traffic before looking up any tenant, agent or Durable Object. */
export async function webhookIngress(request: Request, env: Env, url: URL) {
  if (request.method !== "POST") return webhookResponse({ error: "POST required." }, 405)
  if (url.search || !/^application\/json(?:\s*;|$)/i.test(request.headers.get("content-type") ?? "")) {
    return webhookResponse({ error: "Send application/json without query parameters." }, 400)
  }
  if (!env.VAULT_MASTER_KEY) return unavailable()
  const payload = await verifiedBody(request, env.VAULT_MASTER_KEY, url.pathname).catch(() => null)
  if (!payload) return webhookResponse({ error: "Invalid input." }, 400)
  if (payload instanceof Response) return payload
  const key = await routingTarget(env.VAULT_MASTER_KEY, url.pathname).catch(() => undefined)
  if (!key) return unauthorized()
  return forward(env, key, webhookIngest, payload)
}

/** Only the browser session boundary calls this path. The body cannot supply route or owner. */
export async function webhookManagement(request: Request, env: Env, agent: AgentRef, userID: string) {
  const parts = new URL(request.url).pathname.split("/")
  const key = safeDecode(parts[3] ?? "")
  if (!key || !automationSource(key, agent)) return webhookResponse({ error: "Invalid scope." }, 403)
  if (request.method === "GET") return forward(env, key, webhookSettings, { userID })
  if (request.method !== "POST") return webhookResponse({ error: "Unsupported method." }, 405)
  const input = await readBoundedJsonResponse(new Response(request.body), limit, 5000).catch(() => null)
  if (!input) return webhookResponse({ error: "Invalid webhook settings." }, 400)
  return forward(env, key, webhookSettings, { userID, input })
}

async function forward(env: Env, key: string, path: string, body: object) {
  try {
    return await conversationStub(env, key).fetch("https://conversation" + path, { method: "POST", body: JSON.stringify(body) })
  } catch {
    return unavailable()
  }
}
