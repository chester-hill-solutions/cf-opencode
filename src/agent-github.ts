import { getActiveAccess } from "./agent-access"
import { authenticateRequest, readAuthBinding, withSessionCookies, type AuthActor } from "./auth-session"
import type { AuthorizedWorkspace } from "./workspace-authorization"
import type { Env } from "./env"
import { readBoundedJsonResponse } from "./http-json"
import type { AgentRef } from "./tenancy"
import { githubCallbackPath, githubCodePath, githubStartPath } from "./agent-github-contract"
import type { ConsentActionMethod } from "./agent-credential-consent"
import { agentSettingsName } from "./vault"
import { hasWorkspacePermission, type WorkspacePermission } from "./workspace-permissions"
import { parseWorkspaceRepositoryURL } from "./workspace-repository"

export { githubConnectionPath, githubCodePath } from "./agent-github-contract"
export type { GithubConnection, GithubCodeConnection } from "./agent-github-contract"
export const githubBrokerPrefix = "github-connection:"
export const githubBrokerURL = "https://settings/github/connection"
export const githubCodeBrokerURL = "https://settings/github/code-connection"
export type GithubScope = "metadata" | "code"

type Session = Extract<AuthActor, { kind: "session" }>
export interface GithubAuthority {
  userID: string
  sessionID: string
  home: AgentRef
  agentScope: string
  expiresAt: number
}

type Action = { method: "GET" }
  | { method: "START"; expectedRevision: string; resource: string }
  | { method: "CALLBACK"; state: string; code: string | null; cancelled?: boolean }
  | { method: "PUT"; expectedRevision: string; resource: string; token: string }
  | { method: "PATCH"; expectedRevision: string; reviewEvidence: boolean }
  | { method: "POST" | "DELETE"; expectedRevision: string }
  | { method: ConsentActionMethod }
export type GithubCommand = { authority: GithubAuthority; scope: GithubScope; action: Action }

const METADATA_GITHUB_PERMISSIONS = new Map<string, WorkspacePermission>(Object.entries({
  GET: "github.read", CALLBACK: "github.manage", START: "github.manage", PUT: "github.manage",
  POST: "github.inspect", DELETE: "github.disconnect",
  CONSENT_DISCOVER: "github.inspect", CONSENT_REQUEST: "github.inspect", CONSENT_USE: "github.inspect",
  CONSENT_STATUS: "github.read", CONSENT_RELEASE: "github.read",
  CONSENT_LIST: "github.manage", CONSENT_DECISION: "github.manage", CONSENT_REVOKE: "github.manage",
} as const))

function metadataGithubPermission(method: string) {
  return METADATA_GITHUB_PERMISSIONS.get(method)
}

function codeGithubPermission(method: string) {
  if (method === "GET") return "github.read"
  return ["PUT", "POST", "DELETE", "PATCH"].includes(method) ? "github.manage" : undefined
}

export function githubPermission(method: string, scope: GithubScope = "metadata") {
  return scope === "code" ? codeGithubPermission(method) : metadataGithubPermission(method)
}

export function githubResponse(status: number, body: object) {
  return Response.json(body, { status, headers: { "cache-control": "private, no-store" } })
}

export function githubRefusal(reason: string) {
  switch (reason) {
    case "unauthorized": return githubResponse(422, { error: "GitHub did not accept this token." })
    case "not_found":
    case "insufficient_scope": return githubResponse(424, { error: "GitHub did not confirm repository access." })
    case "rate_limited": return githubResponse(429, { error: "GitHub rate limit reached." })
    default: return githubResponse(503, { error: "GitHub connection unavailable." })
  }
}

async function readAction(request: Request, scope: GithubScope): Promise<Action | undefined> {
  const pathname = new URL(request.url).pathname
  if (scope === "code" && pathname !== githubCodePath) return
  const method = scope === "metadata" && pathname === githubStartPath ? "START" : request.method
  if (method === "GET") return request.method === "GET" ? { method } : undefined
  const value = await readBoundedJsonResponse(new Response(request.body), 2048, 5000).catch(() => null)
  if (!value || typeof value !== "object" || Array.isArray(value)) return
  return parseAction(method, value as Record<string, unknown>, scope)
}

function parseEvidencePatch(method: string, value: Record<string, unknown>, expectedRevision: string): Action | undefined {
  if (method !== "PATCH" || Object.keys(value).length !== 2 || typeof value.reviewEvidence !== "boolean") return undefined
  return { method: "PATCH", expectedRevision, reviewEvidence: value.reviewEvidence }
}

function parseAction(method: string, value: Record<string, unknown>, scope: GithubScope): Action | undefined {
  const { expectedRevision } = value
  if (typeof expectedRevision !== "string" || !/^(?:initial|[a-f0-9-]{36})$/.test(expectedRevision)) return
  const keys = Object.keys(value).length
  if (method === "POST" || method === "DELETE") return keys === 1 ? { method, expectedRevision } : undefined
  if (scope === "code") return parseEvidencePatch(method, value, expectedRevision) ?? parseCodePut(method, value, expectedRevision, keys)
  return parseTarget(method, value, expectedRevision)
}

function parseCodePut(method: string, value: Record<string, unknown>, expectedRevision: string, keys: number): Action | undefined {
  if (method !== "PUT" || keys !== 3) return
  const resource = target(value.repository)
  return resource ? replacement(value.token, resource, expectedRevision) : undefined
}

function parseTarget(method: string, value: Record<string, unknown>, expectedRevision: string): Action | undefined {
  const resource = target(value.repository)
  if (!resource) return
  if (method === "START" && Object.keys(value).length === 2) return { method, expectedRevision, resource }
  if (method === "PUT" && Object.keys(value).length === 3) return replacement(value.token, resource, expectedRevision)
  return undefined
}

function target(repository: unknown) {
  try {
    const resource = parseWorkspaceRepositoryURL(repository).slice("https://github.com/".length)
    if (!/(?:github_pat_|gh[oprsu]_[a-z0-9_]{20})/i.test(resource)) return resource
  } catch { return }
  return undefined
}

function replacement(token: unknown, resource: string, expectedRevision: string): Action | undefined {
  if (typeof token !== "string" || !/^github_pat_[A-Za-z0-9_]{40,200}$/.test(token)) return
  return { method: "PUT", expectedRevision, token, resource }
}

export async function agentGithub(request: Request, env: Env, actor: Session, { agent, agentScope }: AuthorizedWorkspace) {
  const pathname = new URL(request.url).pathname
  const scope: GithubScope = pathname === githubCodePath ? "code" : "metadata"
  if (!actor.binding || new URL(request.url).search) return githubResponse(400, { error: "Invalid request" })
  const action = await readAction(request, scope)
  if (!action) return githubResponse(400, { error: "Check the GitHub repository and fine-grained token." })
  if (action.method === "START" && new URL(request.url).origin !== env.APP_ORIGIN) return githubResponse(403, { error: "Use the configured app origin." })
  return send(env, actor, { agent, agentScope }, { scope, action })
}

function send(env: Env, { sessionID, userID, binding }: Session,
  { agent, agentScope }: Pick<AuthorizedWorkspace, "agent" | "agentScope">, command: Pick<GithubCommand, "scope" | "action">) {
  if (!binding) return githubResponse(403, { error: "Missing session." })
  const home = { tenantID: binding.tenantID, agentID: binding.agentID }
  const authority = { userID, sessionID, home, agentScope, expiresAt: Date.now() + 30_000 }
  return env.SETTINGS.getByName(githubBrokerPrefix + agentSettingsName(agent)).fetch(command.scope === "code" ? githubCodeBrokerURL : githubBrokerURL, {
    method: "POST", body: JSON.stringify({ ...command, authority } satisfies GithubCommand),
  })
}

/** Re-read the live session, binding and workspace role for a consent action. */
export async function currentGithubConsentAccess(
  env: Env,
  agent: AgentRef,
  authority: GithubAuthority,
  method: ConsentActionMethod,
): Promise<boolean> {
  return currentGithubAccess(env, agent, {
    authority,
    scope: "metadata",
    action: { method },
  })
}

/** Re-read the live session, binding and workspace role. Never forward cookies
 * to the broker or use a role captured before provider I/O. */
export async function currentGithubAccess(env: Env, agent: AgentRef, { authority, action, scope }: GithubCommand) {
  const permission = githubPermission(action.method, scope)
  const { userID, sessionID, agentScope, expiresAt } = authority
  if (!permission || !validExpiry(expiresAt)) return false
  const identity = await liveSession(env, authority)
  if (!identity) return false
  const { session, binding } = identity
  const selected = await getActiveAccess(env, {
    kind: "session", sessionID, userID, email: "", binding, setCookieHeaders: new Headers(),
  })
  return selected.agentScope === agentScope && selected.active?.tenantID === agent.tenantID &&
    selected.active.agentID === agent.agentID && hasWorkspacePermission(selected.role, permission) &&
    session.expires_at > Date.now() && expiresAt > Date.now()
}

async function liveSession(env: Env, { home, userID, sessionID }: GithubAuthority) {
  const [binding, session] = await Promise.all([
    readAuthBinding(env, home, sessionID),
    env.TENANCY?.prepare('SELECT expires_at FROM "session" WHERE id=?1 AND user_id=?2')
      .bind(sessionID, userID).first<{ expires_at: number }>(),
  ])
  if (!binding || !session || binding.userID !== userID || binding.sessionID !== sessionID || binding.revokedAt) return
  return { session, binding }
}

function validExpiry(expiry: number) {
  return Number.isSafeInteger(expiry) && expiry > Date.now() && expiry <= Date.now() + 30_000
}


function callbackAction(params: URLSearchParams): Action | undefined {
  const state = params.get("state")
  if (!state || !/^[0-9a-f]{64}$/.test(state) || params.getAll("state").length !== 1) return
  if (params.has("error")) {
    if (params.getAll("error").length !== 1 || params.has("code")) return
    return { method: "CALLBACK", state, code: null, cancelled: params.get("error") === "access_denied" }
  }
  const code = params.get("code")
  if (params.size !== 2 || !code || !/^[a-z0-9_-]{1,256}$/i.test(code)) return
  return { method: "CALLBACK", state, code }
}

function back(result: "connected" | "cancelled" | "stale" | "failed" | "unavailable") {
  return new Response(null, { status: 303, headers: {
    "cache-control": "private, no-store", "referrer-policy": "no-referrer",
    location: "/settings/?github=" + result + "#github",
  } })
}

/** A GitHub browser redirect has no agent headers. The latest authorized
 * selection locates the broker. Only the original session and scope can
 * consume its single-use challenge, before any exchange or credential use. */
async function finish(request: Request, env: Env, url: URL) {
  if (request.method !== "GET" || url.origin !== env.APP_ORIGIN) return back("failed")
  const action = callbackAction(url.searchParams)
  if (!action) return back("failed")
  const auth = await authenticateRequest(request, env)
  if (!auth.ok || auth.actor.kind !== "session") return back("stale")
  const { active, agentScope, role } = await getActiveAccess(env, auth.actor)
  if (!active || !hasWorkspacePermission(role, "github.manage")) return back("stale")
  const response = await send(env, auth.actor, { agent: active, agentScope }, { scope: "metadata", action })
  return withSessionCookies(callbackResponse(response.status), auth.actor)
}

function callbackResponse(status: number) {
  switch (status) {
    case 200: return back("connected")
    case 204: return back("cancelled")
    case 403:
    case 409: return back("stale")
    case 503: return back("unavailable")
    default: return back("failed")
  }
}

export function githubCallback(request: Request, env: Env, url: URL) {
  if (url.pathname === githubCallbackPath) return finish(request, env, url).catch(() => back("unavailable"))
  return undefined
}
