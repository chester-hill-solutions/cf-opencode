/**
 * Per-agent Git egress proxy (R1-7). The container holds only a short-lived
 * scoped grant and a proxy hostname; the real GitHub token is read from the
 * agent's Settings vault inside this Worker only.
 *
 * No real credential is ever returned to the container. Every request is
 * checked against the grant: fixed proxy host, fixed upstream, repository path,
 * HTTP method allowed by the grant operation, and constant-time token hash.
 */
import { bytesToHex, constantTimeEqual, sha256Hex } from "./control-auth"

export const GIT_PROXY_HOST = "git.aboiteau"
export const GIT_PROXY_TTL_MS = 900_000
export const GIT_UPSTREAM = "https://github.com"

const TOKEN_PREFIX = "gpx_"
const REPO_SEGMENT = "[A-Za-z0-9._-]+"
const INFO_REFS = new RegExp(`^/${REPO_SEGMENT}/${REPO_SEGMENT}\\.git/info/refs$`)
const PLAIN_INFO_REFS = new RegExp(`^/${REPO_SEGMENT}/${REPO_SEGMENT}/info/refs$`)
const UPLOAD = new RegExp(`^/${REPO_SEGMENT}/${REPO_SEGMENT}\\.git/git-upload-pack$`)
const PLAIN_UPLOAD = new RegExp(`^/${REPO_SEGMENT}/${REPO_SEGMENT}/git-upload-pack$`)
const RECEIVE = new RegExp(`^/${REPO_SEGMENT}/${REPO_SEGMENT}\\.git/git-receive-pack$`)
const PLAIN_RECEIVE = new RegExp(`^/${REPO_SEGMENT}/${REPO_SEGMENT}/git-receive-pack$`)
const SERVICE_QUERY = /^\?service=git-(?:upload|receive)-pack$/

export type GitOperation = "fetch" | "push"

export interface GitProxyScope {
  version: 1
  conversationID: string
  operation: GitOperation
  /** Optional repository allowlist binding ("owner/repo") for this grant. */
  repository?: string
  tokenSHA256: string
  expiresAt: number
}

export interface GitProxyGrantOptions {
  now?: number
  repository?: string
}

const REPO_COMPONENT = /^[A-Za-z0-9._-]{1,100}$/

function validRepositoryComponent(value: string): boolean {
  return value !== "." && value !== ".." && REPO_COMPONENT.test(value)
}

/** Accept only an exact normalized "owner/repo" without dot components or a .git suffix. */
function validRepository(repository: unknown): repository is string {
  if (typeof repository !== "string" || repository.length > 256) return false
  const segments = repository.split("/")
  if (segments.length !== 2) return false
  const [owner, name] = segments
  if (owner === undefined || name === undefined) return false
  return validRepositoryComponent(owner) && validRepositoryComponent(name) && !name.endsWith(".git")
}

function validGrantOptions(conversationID: string, operation: GitOperation, now: number, repository?: string): boolean {
  return Boolean(conversationID) && (operation === "fetch" || operation === "push") && Number.isFinite(now) &&
    (repository === undefined || validRepository(repository))
}

function normalizedOptions(options: GitProxyGrantOptions | number): GitProxyGrantOptions {
  return typeof options === "number" ? { now: options } : options
}

export interface GitProxyPorts {
  credential(repository: string): Promise<string | undefined>
  fetch(request: Request): Promise<Response>
  now?(): number
}

export async function createGitProxyGrant(
  conversationID: string,
  operation: GitOperation,
  options: GitProxyGrantOptions | number = {},
): Promise<{ scope: GitProxyScope; token: string }> {
  const resolved = normalizedOptions(options)
  const now = resolved.now ?? Date.now()
  const repository = resolved.repository
  if (!validGrantOptions(conversationID, operation, now, repository)) {
    throw new Error("invalid git proxy grant scope")
  }
  const random = crypto.getRandomValues(new Uint8Array(32))
  const token = TOKEN_PREFIX + bytesToHex(random)
  return {
    token,
    scope: {
      version: 1,
      conversationID,
      operation,
      ...(repository ? { repository } : {}),
      tokenSHA256: await sha256Hex(token),
      expiresAt: now + GIT_PROXY_TTL_MS,
    },
  }
}

const noStore = (status: number, message: string) =>
  new Response(message, { status, headers: { "cache-control": "no-store" } })

function validScopeIdentity(scope: GitProxyScope): boolean {
  return typeof scope.conversationID === "string" && scope.conversationID.length > 0 &&
    (scope.operation === "fetch" || scope.operation === "push")
}

function validScopeAccess(scope: GitProxyScope, now: number): boolean {
  return (scope.repository === undefined || validRepository(scope.repository)) &&
    typeof scope.tokenSHA256 === "string" && /^[0-9a-f]{64}$/.test(scope.tokenSHA256) &&
    Number.isFinite(scope.expiresAt) && now < scope.expiresAt
}

function validScope(scope: GitProxyScope, now: number): boolean {
  return Boolean(scope) && scope.version === 1 && validScopeIdentity(scope) && validScopeAccess(scope, now)
}

function proxyUrl(request: Request): URL | undefined {
  try {
    const url = new URL(request.url)
    if (url.protocol !== "http:" || url.hostname !== GIT_PROXY_HOST) return undefined
    if (url.username || url.password || url.port || url.hash) return undefined
    return url
  } catch {
    return undefined
  }
}

function cleanPath(pathname: string): boolean {
  return !pathname.includes("..") && !pathname.includes("//") && !/[^A-Za-z0-9._/-]/.test(pathname)
}

interface GitTarget {
  pathname: string
  search: string
  push: boolean
  infoRefs: boolean
  repository: string
}

function targetRepository(pathname: string) {
  const segments = pathname.split("/")
  const owner = segments[1] ?? ""
  const repo = (segments[2] ?? "").replace(/\.git$/, "")
  return owner && repo ? owner + "/" + repo : undefined
}

function parseGitPath(url: URL): GitTarget | undefined {
  const { pathname, search } = url
  const infoRefs = [INFO_REFS, PLAIN_INFO_REFS].some((pattern) => pattern.test(pathname))
  const upload = [UPLOAD, PLAIN_UPLOAD].some((pattern) => pattern.test(pathname))
  const receive = [RECEIVE, PLAIN_RECEIVE].some((pattern) => pattern.test(pathname))
  if (!infoRefs && !upload && !receive) return undefined
  if (search && !(infoRefs && SERVICE_QUERY.test(search))) return undefined
  const repository = targetRepository(pathname)
  return repository ? { pathname, search, push: receive || search === "?service=git-receive-pack", infoRefs, repository } : undefined
}

/** Parse the exact HTTP git path on the fixed proxy host. */
function gitTarget(request: Request): GitTarget | undefined {
  const url = proxyUrl(request)
  return url && cleanPath(url.pathname) ? parseGitPath(url) : undefined
}

function scopedToken(request: Request): string | undefined {
  const header = request.headers.get("authorization")
  const match = header === null ? null : /^basic ([A-Za-z0-9+/=]+)$/i.exec(header.trim())
  if (!match?.[1]) return undefined
  let decoded: string
  try { decoded = atob(match[1]) } catch { return undefined }
  return /^x-access-token:(gpx_[0-9a-f]{64})$/.exec(decoded)?.[1]
}

async function authorized(request: Request, scope: GitProxyScope): Promise<boolean> {
  const token = scopedToken(request)
  if (!token) return false
  return constantTimeEqual(await sha256Hex(token), scope.tokenSHA256)
}

function grantAllows(request: Request, scope: GitProxyScope, target: GitTarget): boolean {
  if (request.method !== "GET" && request.method !== "POST") return false
  if (scope.repository !== undefined && target.repository !== scope.repository) return false
  if (target.push && scope.operation !== "push") return false
  if (!target.push && scope.operation === "push" && request.method === "POST") return false
  return true
}

async function resolveCredential(ports: GitProxyPorts, repository: string): Promise<string | undefined> {
  try {
    const value = await ports.credential(repository)
    return value && /^[\x21-\x7e]{1,4096}$/.test(value) ? value : undefined
  } catch {
    return undefined
  }
}

function upstreamRequest(request: Request, target: GitTarget, credential: string): Request {
  const headers = new Headers()
  for (const name of ["accept", "content-type", "git-protocol"]) {
    const value = request.headers.get(name)
    if (value) headers.set(name, value)
  }
  headers.set("authorization", "Basic " + btoa("x-access-token:" + credential))
  headers.set("user-agent", "aboiteau-git-egress")
  const body = request.method === "GET" || request.method === "HEAD" ? undefined : (request.body ?? new Uint8Array())
  return new Request(GIT_UPSTREAM + target.pathname + target.search, { method: request.method, headers, body, redirect: "manual" })
}

async function forwardUpstream(response: Response): Promise<Response> {
  if (response.status >= 300 && response.status < 400) {
    await response.body?.cancel().catch(() => {})
    return noStore(502, "git upstream redirect refused")
  }
  if (response.status >= 400) {
    const status = [401, 403, 404].includes(response.status) ? response.status : 502
    await response.body?.cancel().catch(() => {})
    return noStore(status, "git upstream refused the request")
  }
  const headers = new Headers({ "cache-control": "no-store" })
  const contentType = response.headers.get("content-type")
  if (contentType) headers.set("content-type", contentType)
  return new Response(response.body, { status: response.status, headers })
}

function methodStatus(request: Request): number {
  return request.method === "GET" || request.method === "POST" ? 403 : 405
}

async function admit(request: Request, scope: GitProxyScope, ports: GitProxyPorts, now: number) {
  if (!validScope(scope, now)) return noStore(403, "git proxy grant expired or invalid")
  const target = gitTarget(request)
  if (!target) return noStore(404, "git proxy endpoint not found")
  if (!grantAllows(request, scope, target)) return noStore(methodStatus(request), "git operation outside this grant")
  if (!await authorized(request, scope)) return noStore(401, "invalid git proxy authorization")
  if (!validScope(scope, ports.now?.() ?? now)) return noStore(403, "git proxy grant expired or invalid")
  const credential = await resolveCredential(ports, target.repository)
  return credential ? { target, credential } : noStore(503, "git credential unavailable")
}

export async function proxyGitRequest(request: Request, scope: GitProxyScope, ports: GitProxyPorts): Promise<Response> {
  try {
    const admitted = await admit(request, scope, ports, ports.now?.() ?? Date.now())
    if (admitted instanceof Response) return admitted
    const upstream = await ports.fetch(upstreamRequest(request, admitted.target, admitted.credential))
    return await forwardUpstream(upstream)
  } catch {
    return noStore(502, "git upstream unavailable")
  }
}