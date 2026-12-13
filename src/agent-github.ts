import { getActiveAccess } from "./agent-access"
import { readAuthBinding, type AuthActor } from "./auth-session"
import type { AuthorizedWorkspace } from "./workspace-authorization"
import type { Env } from "./env"
import { readBoundedJsonResponse } from "./http-json"
import type { AgentRef } from "./tenancy"
import { agentSettingsName } from "./vault"
import { hasWorkspacePermission } from "./workspace-permissions"
import { parseWorkspaceRepositoryURL } from "./workspace-repository"

export { githubConnectionPath } from "./agent-github-contract"
export type { GithubConnection } from "./agent-github-contract"
export const githubBrokerPrefix = "github-connection:"
export const githubBrokerURL = "https://settings/github/connection"

type Session = Extract<AuthActor, { kind: "session" }>
export interface GithubAuthority {
  userID: string
  sessionID: string
  home: AgentRef
  agentScope: string
  expiresAt: number
}

type Action = { method: "GET" }
  | { method: "PUT"; expectedRevision: string; resource: string; token: string }
  | { method: "POST" | "DELETE"; expectedRevision: string }
export type GithubCommand = { authority: GithubAuthority; action: Action }

export function githubPermission(method: string) {
  switch (method) {
    case "GET": return "github.read"
    case "PUT": return "github.manage"
    case "POST": return "github.inspect"
    case "DELETE": return "github.disconnect"
    default: return undefined
  }
}

export function githubResponse(status: number, body: object) {
  return Response.json(body, { status, headers: { "cache-control": "private, no-store" } })
}

async function readAction(request: Request): Promise<Action | undefined> {
  const { method } = request
  if (method === "GET") return { method }
  const value = await readBoundedJsonResponse(new Response(request.body), 2048, 5000).catch(() => null)
  if (!value || typeof value !== "object" || Array.isArray(value)) return
  return parseAction(method, value as Record<string, unknown>)
}

function parseAction(method: string, value: Record<string, unknown>): Action | undefined {
  const { expectedRevision } = value
  if (typeof expectedRevision !== "string" || !/^(?:initial|[a-f0-9-]{36})$/.test(expectedRevision)) return
  if ((method === "POST" || method === "DELETE") && Object.keys(value).length === 1) return { method, expectedRevision }
  if (method === "PUT" && Object.keys(value).length === 3) return replacement(value, expectedRevision)
  return undefined
}

function replacement({ repository, token }: Record<string, unknown>, expectedRevision: string): Action | undefined {
  if (typeof token !== "string" || !/^github_pat_[A-Za-z0-9_]{40,200}$/.test(token)) return
  try {
    const resource = parseWorkspaceRepositoryURL(repository).slice("https://github.com/".length)
    if (!resource.includes("github_pat_")) return { method: "PUT", expectedRevision, token, resource }
  } catch { return }
  return undefined
}

export async function agentGithub(request: Request, env: Env, actor: Session, { agent, agentScope }: AuthorizedWorkspace) {
  const { sessionID, userID, binding } = actor
  if (!binding || new URL(request.url).search) return githubResponse(400, { error: "Invalid request" })
  const action = await readAction(request)
  if (!action) return githubResponse(400, { error: "Check the GitHub repository and fine-grained token." })
  const home = { tenantID: binding.tenantID, agentID: binding.agentID }
  const authority = { userID, sessionID, home, agentScope, expiresAt: Date.now() + 30_000 }
  return env.SETTINGS.getByName(githubBrokerPrefix + agentSettingsName(agent)).fetch(githubBrokerURL, {
    method: "POST", body: JSON.stringify({ action, authority } satisfies GithubCommand),
  })
}

/** Re-read the live session, binding and workspace role. Never forward cookies
 * to the broker or use a role captured before provider I/O. */
export async function currentGithubAccess(env: Env, agent: AgentRef, { authority, action }: GithubCommand) {
  const permission = githubPermission(action.method)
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
