/**
 * Use a stored provider credential without returning its value to the agent.
 *
 * The Settings Durable Object owns both the ciphertext and this broker. A
 * conversation forwards a bounded request; this module reads the credential,
 * attaches the provider's auth header, calls the provider's fixed host, and
 * returns the provider's response with the credential redacted. The plaintext
 * never leaves the Settings object except on the outbound provider request.
 *
 * Two ports carry the policy. The catalog fixes the host and the auth style,
 * and the `operations` port says which methods and paths the host permits on
 * that host. An unknown provider, a disallowed operation, an absolute URL, a
 * different host, a redirect or an unsupported auth style is refused before
 * any credential is read.
 */

import type { ProviderCredentialDescriptor } from "@chester-hill-solutions/credential-catalog"
import { createRedactor } from "@chester-hill-solutions/vault/core"

const REQUEST_LIMIT = 256 * 1024
const RESPONSE_LIMIT = 64 * 1024
const HEADER_LIMIT = 32
const PATH_LIMIT = 2_048
const METHODS = new Set(["GET", "POST", "PUT", "PATCH", "DELETE"])
const ALLOWED_HEADERS = new Set(["accept", "content-type"])

export interface CredentialUseInput {
  provider: string
  method?: string
  path: string
  headers?: Record<string, string>
  body?: string
}

export interface CredentialUseResult {
  status: number
  contentType: string
  body: string
}

/**
 * One permitted request shape on the provider host.
 *
 * `path` is a pathname pattern; `*` matches any run of characters, so
 * `/emails/X/cancel` matches `/emails/abc/cancel`. A query string is never
 * part of the match.
 */
export interface CredentialOperation {
  method: string
  path: string
}

/**
 * What the host records after a credential-use attempt.
 *
 * The pathname is the only request detail kept: never a query string, header
 * or body, and never the credential value.
 */
export interface CredentialAuditEvent {
  at: string
  provider: string
  method: string
  path: string
  /** The provider response status, or the broker's refusal status. */
  status: number
  durationMs: number
  outcome: "ok" | "error"
}

export type CredentialAudit = (event: CredentialAuditEvent) => void | Promise<void>

export interface CredentialBrokerDeps {
  /** The provider descriptors the host trusts. The Cloudflare and standalone adapters pass the CHS catalog. */
  catalog: readonly ProviderCredentialDescriptor[]
  /** The operations the host permits for a provider id. A provider with no entry permits nothing. */
  operations(provider: string): readonly CredentialOperation[]
  read(key: string): Promise<string | null>
  fetch(input: Request | string | URL, init?: RequestInit): Promise<Response>
  /** Optional: record the attempt. A sink failure never changes the result. */
  audit?: CredentialAudit
}

export class CredentialUseError extends Error {
  constructor(readonly status: number, message: string) {
    super(message)
  }
}

function descriptorFor(catalog: readonly ProviderCredentialDescriptor[], provider: string): ProviderCredentialDescriptor | undefined {
  return catalog.find((descriptor) => descriptor.id === provider)
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function providerOf(value: Record<string, unknown>): string {
  if (typeof value.provider !== "string" || value.provider.length === 0 || value.provider.length > 64) {
    throw new CredentialUseError(400, "provider is required")
  }
  return value.provider
}

function methodOf(value: Record<string, unknown>): string {
  const method = typeof value.method === "string" ? value.method.toUpperCase() : "GET"
  if (!METHODS.has(method)) throw new CredentialUseError(405, "method is not allowed")
  return method
}

function pathOf(value: Record<string, unknown>): string {
  if (typeof value.path !== "string" || !value.path.startsWith("/") || value.path.length > PATH_LIMIT) {
    throw new CredentialUseError(400, "path must be a relative path on the provider host")
  }
  return value.path
}

function headersOf(value: unknown): Record<string, string> | undefined {
  if (value === undefined) return undefined
  if (!record(value)) throw new CredentialUseError(400, "headers must be an object")
  const safe: Record<string, string> = {}
  for (const [name, header] of Object.entries(value).slice(0, HEADER_LIMIT)) {
    const lower = name.toLowerCase()
    if (!ALLOWED_HEADERS.has(lower) || typeof header !== "string" || header.length > 1_024) {
      throw new CredentialUseError(400, "header is not allowed")
    }
    safe[lower] = header
  }
  return Object.keys(safe).length > 0 ? safe : undefined
}

function bodyOf(value: unknown, method: string): string | undefined {
  if (value === undefined) return undefined
  if (typeof value !== "string") throw new CredentialUseError(400, "body must be text")
  if (new TextEncoder().encode(value).byteLength > REQUEST_LIMIT) throw new CredentialUseError(413, "body is too large")
  if (method === "GET" || method === "HEAD") throw new CredentialUseError(400, "GET requests cannot carry a body")
  return value
}

function inputOf(value: unknown): CredentialUseInput {
  if (!record(value)) throw new CredentialUseError(400, "request must be an object")
  const provider = providerOf(value)
  const method = methodOf(value)
  const path = pathOf(value)
  const headers = headersOf(value.headers)
  const body = bodyOf(value.body, method)
  return {
    provider,
    method,
    path,
    ...(body !== undefined ? { body } : {}),
    ...(headers ? { headers } : {}),
  }
}

function target(descriptor: ProviderCredentialDescriptor, path: string): URL {
  const base = new URL(`https://${descriptor.verify.host}`)
  const url = new URL(path, base)
  if (url.origin !== base.origin || url.username || url.password) {
    throw new CredentialUseError(400, "path must stay on the provider host")
  }
  return url
}

/** Glob match for a pathname, with `*` matching any run of characters. */
function pathMatches(pattern: string, pathname: string): boolean {
  const parts = pattern.split("*")
  if (parts.length === 1) return pathname === pattern
  const head = parts[0] ?? ""
  if (!pathname.startsWith(head)) return false
  let index = head.length
  for (const part of parts.slice(1, -1)) {
    const found = pathname.indexOf(part, index)
    if (found < 0) return false
    index = found + part.length
  }
  const tail = parts[parts.length - 1] ?? ""
  return pathname.length >= index + tail.length && pathname.endsWith(tail)
}

function operationAllows(
  operations: readonly CredentialOperation[],
  method: string,
  pathname: string,
): boolean {
  return operations.some((operation) =>
    (operation.method === "*" || operation.method.toUpperCase() === method) &&
    pathMatches(operation.path, pathname))
}

function assertOperation(
  deps: CredentialBrokerDeps,
  descriptor: ProviderCredentialDescriptor,
  method: string,
  pathname: string,
): void {
  if (!operationAllows(deps.operations(descriptor.id), method, pathname)) {
    throw new CredentialUseError(403, `operation ${method} ${pathname} is not allowed for this provider`)
  }
}

function supportedAuth(descriptor: ProviderCredentialDescriptor) {
  const auth = descriptor.auth
  if (auth.type === "oauth2") throw new CredentialUseError(501, "OAuth2 credential use is not supported yet")
  if (auth.type !== "bearer" && auth.type !== "header") {
    throw new CredentialUseError(501, "credential type is not supported yet")
  }
  return auth
}

async function authFor(
  descriptor: ProviderCredentialDescriptor,
  auth: ReturnType<typeof supportedAuth>,
  deps: CredentialBrokerDeps,
): Promise<{ name: string; value: string; secret: string }> {
  const secret = await deps.read(`provider:${descriptor.id}:${auth.field}`)
  if (secret === null || secret.length === 0) {
    throw new CredentialUseError(409, "credential is not stored")
  }
  if (auth.type === "bearer") {
    return { name: "authorization", value: `Bearer ${secret}`, secret }
  }
  const separator = auth.header.indexOf(":")
  if (separator <= 0) throw new CredentialUseError(500, "credential descriptor is malformed")
  const name = auth.header.slice(0, separator).trim()
  const prefix = auth.header.slice(separator + 1).trim()
  return { name: name.toLowerCase(), value: `${prefix} ${secret}`.trim(), secret }
}

function upstreamHeaders(input: CredentialUseInput, auth: { name: string; value: string }): Headers {
  const headers = new Headers()
  for (const [name, value] of Object.entries(input.headers ?? {})) headers.set(name, value)
  headers.set(auth.name, auth.value)
  return headers
}

async function boundedBytes(response: Response, limit: number): Promise<Uint8Array> {
  const body = response.body
  if (!body) return new Uint8Array()
  const chunks: Uint8Array[] = []
  let total = 0
  const timer = setTimeout(() => { void body.cancel().catch(() => undefined) }, 10_000)
  try {
    for await (const chunk of body) {
      total += chunk.byteLength
      if (total > limit) throw new CredentialUseError(502, "provider response was too large")
      chunks.push(chunk)
    }
  } catch (error) {
    if (error instanceof CredentialUseError) throw error
    throw new CredentialUseError(502, "provider response timed out")
  } finally {
    clearTimeout(timer)
  }
  const joined = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    joined.set(chunk, offset)
    offset += chunk.byteLength
  }
  return joined
}

async function responseOf(response: Response, secret: string): Promise<CredentialUseResult> {
  if (response.status >= 300 && response.status < 400) throw new CredentialUseError(502, "provider redirect refused")
  const bytes = await boundedBytes(response, RESPONSE_LIMIT)
  const body = new TextDecoder().decode(bytes)
  return {
    status: response.status,
    contentType: response.headers.get("content-type") ?? "application/octet-stream",
    body: createRedactor({ known: [secret] }).redact(body),
  }
}

/** The safe audit fields, extracted even when the request itself is invalid. */
function auditFields(value: unknown): { provider: string; method: string; path: string } {
  if (!record(value)) return { provider: "unknown", method: "GET", path: "[invalid]" }
  const provider = typeof value.provider === "string" && value.provider.length > 0
    ? value.provider.slice(0, 64)
    : "unknown"
  const method = typeof value.method === "string" ? value.method.toUpperCase().slice(0, 16) : "GET"
  const raw = typeof value.path === "string" ? value.path : ""
  const pathname = raw.split("?")[0]?.split("#")[0] ?? ""
  const path = pathname.startsWith("/") ? pathname.slice(0, PATH_LIMIT) : "[invalid]"
  return { provider, method, path }
}

async function emitAudit(
  deps: CredentialBrokerDeps,
  value: unknown,
  attempt: { started: number; status: number; outcome: "ok" | "error" },
): Promise<void> {
  if (!deps.audit) return
  try {
    await deps.audit({
      at: new Date().toISOString(),
      ...auditFields(value),
      status: attempt.status,
      durationMs: Date.now() - attempt.started,
      outcome: attempt.outcome,
    })
  } catch {
    // An audit sink is never allowed to change the credential result.
  }
}

export async function useCredential(value: unknown, deps: CredentialBrokerDeps): Promise<CredentialUseResult> {
  const started = Date.now()
  try {
    const result = await performCredentialUse(value, deps)
    await emitAudit(deps, value, { started, status: result.status, outcome: "ok" })
    return result
  } catch (error) {
    await emitAudit(deps, value, {
      started,
      status: error instanceof CredentialUseError ? error.status : 502,
      outcome: "error",
    })
    throw error
  }
}

async function performCredentialUse(value: unknown, deps: CredentialBrokerDeps): Promise<CredentialUseResult> {
  const input = inputOf(value)
  const descriptor = descriptorFor(deps.catalog, input.provider)
  if (!descriptor) throw new CredentialUseError(404, "provider is not supported")
  const url = target(descriptor, input.path)
  const style = supportedAuth(descriptor)
  assertOperation(deps, descriptor, input.method ?? "GET", url.pathname)
  const auth = await authFor(descriptor, style, deps)
  let response: Response
  try {
    response = await deps.fetch(url, {
      method: input.method,
      headers: upstreamHeaders(input, auth),
      ...(input.body !== undefined ? { body: input.body } : {}),
      redirect: "manual",
      signal: AbortSignal.timeout(15_000),
    })
  } catch {
    throw new CredentialUseError(502, "provider request failed")
  }
  return responseOf(response, auth.secret)
}

/** Route wrapper: a broker failure is a small JSON error, never a credential. */
export async function credentialUseResponse(value: unknown, deps: CredentialBrokerDeps): Promise<Response> {
  try {
    return Response.json(await useCredential(value, deps), { headers: { "cache-control": "no-store" } })
  } catch (error) {
    const status = error instanceof CredentialUseError ? error.status : 502
    const message = error instanceof CredentialUseError ? error.message : "credential use failed"
    return Response.json({ error: message }, { status, headers: { "cache-control": "no-store" } })
  }
}
