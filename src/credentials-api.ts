import type { Env } from "./env"
import { parseAgentID } from "./agent-records"
import {
  effectiveAccess,
  validateCredentialInput,
  validatePolicy,
  type CredentialAuth,
  type CredentialEnrichment,
  type PublicCredential,
  type WorkspacePolicy,
} from "./workspace-credentials"
import { isRecord, methodNotAllowed, operatorAuthorize, readJsonObject } from "./api-json"
import { safeDecode, settingsDo } from "./worker-routes"

type Target =
  | { kind: "credentials" }
  | { kind: "link" }
  | { kind: "credential"; name: string }
  | { kind: "verify"; name: string }
  | { kind: "policy" }
  | { kind: "access"; agent: string }

function targetFor(parts: string[]): Target | undefined {
  if (parts[1] !== "api") return undefined
  if (parts.length === 4 && parts[2] === "credentials" && parts[3] === "link") return { kind: "link" }
  return credentialsTarget(parts) ?? policyTarget(parts) ?? accessTarget(parts)
}

function credentialsTarget(parts: string[]): Target | undefined {
  if (parts.length === 3 && parts[2] === "credentials") return { kind: "credentials" }
  if (parts[2] === "credentials" && (parts.length === 4 || parts.length === 5)) {
    const name = safeDecode(parts[3] ?? "")
    if (!name) return { kind: "credential", name: "" }
    if (parts.length === 4) return { kind: "credential", name }
    return parts[4] === "verify" ? { kind: "verify", name } : undefined
  }
  return undefined
}

function policyTarget(parts: string[]): Target | undefined {
  return parts.length === 3 && parts[2] === "policy" ? { kind: "policy" } : undefined
}

function accessTarget(parts: string[]): Target | undefined {
  if (parts.length === 5 && parts[2] === "agents" && parts[4] === "access") {
    return { kind: "access", agent: safeDecode(parts[3] ?? "") ?? "" }
  }
  return undefined
}

const readBody = readJsonObject

async function credentialNames(env: Env): Promise<string[] | Response> {
  const response = await settingsDo(env, "/credentials")
  if (!response.ok) return response
  const data: unknown = await response.json()
  if (!isRecord(data) || !Array.isArray(data.credentials)) {
    return Response.json({ code: "CREDENTIAL_STORE_UNAVAILABLE" }, { status: 503 })
  }
  return data.credentials.flatMap((item) =>
    isRecord(item) && typeof item.name === "string" ? [item.name] : [])
}

/** A non-empty secret, or the refusal to return. */
function secretFrom(body: Record<string, unknown>): string | Response {
  return typeof body.secret === "string" && body.secret.length > 0
    ? body.secret
    : Response.json({ code: "INVALID_CREDENTIAL" }, { status: 400 })
}

async function createCredential(request: Request, env: Env): Promise<Response> {
  const body = await readBody(request)
  if (body instanceof Response) return body
  const secret = secretFrom(body)
  if (secret instanceof Response) return secret
  const existing = await credentialNames(env)
  if (existing instanceof Response) return existing
  const result = validateCredentialInput(
    { name: body.name, service: body.service, baseUrl: body.baseUrl, hosts: body.hosts, auth: body.auth },
    { existing, now: Date.now() },
  )
  if (!result.ok) {
    return Response.json({ code: result.code }, { status: result.code === "CREDENTIAL_EXISTS" ? 409 : 400 })
  }
  const { name, service, baseUrl, hosts, auth } = result.value
  return settingsDo(env, "/credentials/put", {
    credential: { name, service, baseUrl, hosts, auth },
    secret,
  }, "POST")
}

async function credentialItem(
  request: Request,
  env: Env,
  target: Extract<Target, { kind: "credential" | "verify" }>,
): Promise<Response> {
  if (!target.name) return Response.json({ code: "INVALID_CREDENTIAL" }, { status: 400 })
  if (target.kind === "verify") {
    return request.method === "POST"
      ? settingsDo(env, "/credentials/verify", { name: target.name }, "POST")
      : methodNotAllowed("POST")
  }
  if (request.method === "GET") return settingsDo(env, "/credentials/get", { name: target.name }, "POST")
  if (request.method === "DELETE") return deleteCredential(request, env, target.name)
  if (request.method !== "PUT") return methodNotAllowed("GET, PUT, DELETE")
  const body = await readBody(request)
  if (body instanceof Response) return body
  const secret = secretFrom(body)
  if (secret instanceof Response) return secret
  return settingsDo(env, "/credentials/rotate", { name: target.name, secret }, "POST")
}

async function deleteCredential(request: Request, env: Env, name: string): Promise<Response> {
  const cascade = new URL(request.url).searchParams.get("cascade") === "1"
  return settingsDo(env, "/credentials/delete", { name, ...(cascade ? { cascade: true } : {}) }, "POST")
}

async function knownAgents(env: Env): Promise<string[] | Response> {
  if (!env.TENANCY) return ["default"]
  try {
    const rows = await env.TENANCY.prepare("SELECT id FROM agents ORDER BY id").bind().all<{ id: string }>()
    return (rows.results ?? []).map((row) => row.id)
  } catch {
    return Response.json({ code: "TENANCY_UNAVAILABLE" }, { status: 503 })
  }
}

async function updatePolicy(request: Request, env: Env): Promise<Response> {
  const body = await readBody(request)
  if (body instanceof Response) return body
  const agents = await knownAgents(env)
  if (agents instanceof Response) return agents
  const credentials = await credentialNames(env)
  if (credentials instanceof Response) return credentials
  const result = validatePolicy(body, { agents, credentials })
  if (!result.ok) return Response.json({ code: result.code }, { status: 400 })
  return settingsDo(env, "/policy", { expectedVersion: body.version, policy: result.value }, "POST")
}

async function accessProjection(agentInput: string, env: Env): Promise<Response> {
  const parsed = parseAgentID(agentInput)
  if (!parsed.ok) return Response.json({ error: parsed.error, code: parsed.code }, { status: 400 })
  const agent = parsed.value
  if (env.TENANCY) {
    try {
      const row = await env.TENANCY.prepare("SELECT id FROM agents WHERE id = ?1").bind(agent).first<{ id: string }>()
      if (!row) return Response.json({ code: "UNKNOWN_AGENT" }, { status: 404 })
    } catch {
      return Response.json({ code: "TENANCY_UNAVAILABLE" }, { status: 503 })
    }
  } else if (agent !== "default") {
    return Response.json({ code: "UNKNOWN_AGENT" }, { status: 404 })
  }
  return loadAccess(agent, env)
}

async function loadAccess(agent: string, env: Env): Promise<Response> {
  const [policyResponse, credentialResponse] = await Promise.all([
    settingsDo(env, "/policy"),
    settingsDo(env, "/credentials"),
  ])
  if (!policyResponse.ok) return policyResponse
  if (!credentialResponse.ok) return credentialResponse
  const [policyData, credentialData]: [unknown, unknown] = await Promise.all([
    policyResponse.json(),
    credentialResponse.json(),
  ])
  if (!isRecord(policyData) || !isWorkspacePolicy(policyData.policy) ||
    !isRecord(credentialData) || !Array.isArray(credentialData.credentials)) {
    return Response.json({ code: "CREDENTIAL_STORE_UNAVAILABLE" }, { status: 503 })
  }
  const credentials = credentialData.credentials.filter(isPublicCredential)
  return Response.json(effectiveAccess(policyData.policy, agent, credentials, { delivery: "unavailable" }))
}

async function validateLinkAgent(agentInput: unknown, env: Env): Promise<string | Response> {
  const parsed = parseAgentID(agentInput)
  if (!parsed.ok) return Response.json({ code: parsed.code }, { status: 400 })
  const agent = parsed.value
  if (!env.TENANCY) {
    return agent === "default" ? agent : Response.json({ code: "UNKNOWN_AGENT" }, { status: 404 })
  }
  try {
    const row = await env.TENANCY.prepare("SELECT id FROM agents WHERE id = ?1")
      .bind(agent).first<{ id: string }>()
    return row ? agent : Response.json({ code: "UNKNOWN_AGENT" }, { status: 404 })
  } catch {
    return Response.json({ code: "TENANCY_UNAVAILABLE" }, { status: 503 })
  }
}

async function createCredentialLink(request: Request, env: Env): Promise<Response> {
  const body = await readBody(request)
  if (body instanceof Response) return body
  const agent = await validateLinkAgent(body.agent, env)
  if (agent instanceof Response) return agent
  const created = await settingsDo(env, "/credential-link/create", {
    name: body.name, service: body.service, baseUrl: body.baseUrl, agent,
  }, "POST")
  if (!created.ok) return created
  const result: unknown = await created.json().catch(() => undefined)
  if (!isRecord(result) || typeof result.token !== "string" || typeof result.expiresAt !== "number") {
    return Response.json({ code: "CREDENTIAL_STORE_UNAVAILABLE" }, { status: 503 })
  }
  return Response.json({ url: `${new URL(request.url).origin}/connect/${result.token}`, expiresAt: result.expiresAt })
}

function isWorkspacePolicy(value: unknown): value is WorkspacePolicy {
  if (!isRecord(value) || typeof value.version !== "number" || !isRecord(value.agents)) return false
  return Object.values(value.agents).every((grant) =>
    isRecord(grant) && Array.isArray(grant.credentials) &&
    grant.credentials.every((name) => typeof name === "string"))
}

function isCredentialAuth(value: unknown): value is CredentialAuth {
  return isRecord(value) && (value.scheme === "bearer" ||
    (value.scheme === "header" && typeof value.name === "string"))
}

function isCredentialEnrichment(value: unknown): value is CredentialEnrichment {
  return isRecord(value) && ["unverified", "verified", "rejected", "unreachable"].includes(String(value.status)) &&
    Array.isArray(value.notices)
}

function isPublicCredential(value: unknown): value is PublicCredential {
  return isRecord(value) && typeof value.name === "string" && typeof value.service === "string" &&
    typeof value.baseUrl === "string" && isCredentialAuth(value.auth) && isCredentialEnrichment(value.enrichment)
}

function htmlPage(content: string, status = 200): Response {
  return new Response(`<!doctype html><html lang="en"><meta charset="utf-8"><title>Connect service</title><body>${content}</body></html>`, {
    status,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      "referrer-policy": "no-referrer",
      "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'",
      "x-frame-options": "DENY",
    },
  })
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (character) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  })[character] ?? character)
}

function linkError(status = 400): Response {
  return htmlPage("<h1>Could not connect service</h1><p>A new link is required. Ask the operator to create one.</p>", status)
}

async function linkMetadata(env: Env, token: string, action: "peek" | "consume"): Promise<Response> {
  return settingsDo(env, `/credential-link/${action}`, { token }, "POST")
}

function limitedFormStream(stream: ReadableStream<Uint8Array>): ReadableStream<Uint8Array> {
  let size = 0
  return stream.pipeThrough(new TransformStream({
    transform(chunk, controller) {
      size += chunk.byteLength
      if (size > 8192) throw new RangeError("form body too large")
      controller.enqueue(chunk)
    },
  }))
}

async function formBody(request: Request): Promise<URLSearchParams | undefined> {
  if (request.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() !== "application/x-www-form-urlencoded") {
    return undefined
  }
  if (Number(request.headers.get("content-length") ?? 0) > 8192 || !request.body) return undefined
  try {
    const body = await new Response(limitedFormStream(request.body)).arrayBuffer()
    return new URLSearchParams(new TextDecoder().decode(body))
  } catch {
    return undefined
  }
}

async function grantCredentialOnce(env: Env, agent: string, name: string): Promise<"ok" | "conflict" | "failed"> {
  const response = await settingsDo(env, "/policy")
  if (!response.ok) return "failed"
  const data: unknown = await response.json().catch(() => undefined)
  if (!isRecord(data) || !isWorkspacePolicy(data.policy)) return "failed"
  const policy = data.policy
  const current = policy.agents[agent]?.credentials ?? []
  if (current.includes(name)) return "ok"
  const next = {
    version: policy.version + 1,
    agents: { ...policy.agents, [agent]: { credentials: [...current, name] } },
  }
  const saved = await settingsDo(env, "/policy", { expectedVersion: policy.version, policy: next }, "POST")
  return saved.status === 409 ? "conflict" : saved.ok ? "ok" : "failed"
}

async function grantCredential(env: Env, agent: string, name: string): Promise<boolean> {
  const first = await grantCredentialOnce(env, agent, name)
  return first === "conflict"
    ? (await grantCredentialOnce(env, agent, name)) === "ok"
    : first === "ok"
}

interface LinkMetadata {
  name: string
  service: string
  baseUrl: string
  agent: string
}

async function consumeLink(env: Env, token: string): Promise<LinkMetadata | Response> {
  const consumed = await linkMetadata(env, token, "consume")
  if (!consumed.ok) return linkError(consumed.status === 404 || consumed.status === 410 ? consumed.status : 400)
  const link: unknown = await consumed.json().catch(() => undefined)
  if (!isRecord(link) || typeof link.name !== "string" || typeof link.service !== "string" ||
    typeof link.baseUrl !== "string" || typeof link.agent !== "string") return linkError(500)
  return { name: link.name, service: link.service, baseUrl: link.baseUrl, agent: link.agent }
}

async function storeAndGrant(
  env: Env,
  link: LinkMetadata,
  secret: string,
): Promise<"ok" | "duplicate" | "store-failed" | "grant-failed"> {
  const stored = await settingsDo(env, "/credentials/put", {
    credential: { name: link.name, service: link.service, baseUrl: link.baseUrl },
    secret,
  }, "POST")
  if (!stored.ok) return stored.status === 409 ? "duplicate" : "store-failed"
  return await grantCredential(env, link.agent, link.name) ? "ok" : "grant-failed"
}

async function submitCredentialLink(request: Request, env: Env, token: string): Promise<Response> {
  const form = await formBody(request)
  const secret = form?.get("secret")
  if (typeof secret !== "string" || secret.length === 0) return linkError(400)
  const link = await consumeLink(env, token)
  if (link instanceof Response) return link
  const result = await storeAndGrant(env, link, secret)
  if (result === "duplicate") return linkError(409)
  if (result === "store-failed") return linkError(503)
  if (result === "grant-failed") {
    return htmlPage("<h1>Credential saved</h1><p>Agent access could not be updated. Contact the operator.</p>", 503)
  }
  return htmlPage("<h1>Service connected</h1><p>Your credential is saved and granted to the agent.</p>")
}

async function displayLinkForm(env: Env, token: string): Promise<Response> {
  const metadata = await linkMetadata(env, token, "peek")
  if (!metadata.ok) return linkError(metadata.status === 404 || metadata.status === 410 ? metadata.status : 503)
  const link: unknown = await metadata.json().catch(() => undefined)
  if (!isRecord(link) || typeof link.service !== "string") return linkError(503)
  return htmlPage(`<h1>Connect ${escapeHtml(link.service)}</h1><form method="post"><label>Service credential <input type="password" name="secret" autocomplete="off" required></label><button type="submit">Save credential</button></form>`)
}

/** Browser capability flow; the URL token is never put into the returned HTML. */
export async function credentialLinkBrowserRoute(
  request: Request,
  env: Env,
  url: URL,
): Promise<Response | undefined> {
  if (!url.pathname.startsWith("/connect/")) return undefined
  const parts = url.pathname.split("/")
  const token = parts.length === 3 ? safeDecode(parts[2] ?? "") : undefined
  if (!token || !/^[A-Za-z0-9_-]{43}$/.test(token)) return linkError(404)
  if (request.method !== "GET" && request.method !== "POST") return linkError(405)
  if (request.method === "POST") return submitCredentialLink(request, env, token)
  return displayLinkForm(env, token)
}


async function dispatchTarget(request: Request, env: Env, target: Target): Promise<Response> {
  if (target.kind === "credentials") return credentialsCollection(request, env)
  if (target.kind === "link") {
    return request.method === "POST" ? createCredentialLink(request, env) : methodNotAllowed("POST")
  }
  if (target.kind === "credential" || target.kind === "verify") return credentialItem(request, env, target)
  if (target.kind === "policy") return policyCollection(request, env)
  return request.method === "GET" ? accessProjection(target.agent, env) : methodNotAllowed("GET")
}

async function credentialsCollection(request: Request, env: Env): Promise<Response> {
  if (request.method === "GET") return settingsDo(env, "/credentials")
  return request.method === "POST" ? createCredential(request, env) : methodNotAllowed("GET, POST")
}

async function policyCollection(request: Request, env: Env): Promise<Response> {
  if (request.method === "GET") return settingsDo(env, "/policy")
  return request.method === "PUT" ? updatePolicy(request, env) : methodNotAllowed("GET, PUT")
}

export async function credentialsRoute(
  request: Request,
  env: Env,
  parts: string[],
): Promise<Response | undefined> {
  const url = new URL(request.url)
  if (url.pathname.startsWith("/connect/")) return credentialLinkBrowserRoute(request, env, url)
  const target = targetFor(parts)
  if (!target) return undefined
  const denied = operatorAuthorize(request, env.API_TOKEN)
  if (denied) return denied
  return dispatchTarget(request, env, target)
}
