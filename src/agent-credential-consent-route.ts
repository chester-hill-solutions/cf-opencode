/**
 * Hosted Worker and agent-tool entry points for the GitHub inspection consent.
 *
 * Browser routes carry the verified session actor and selected workspace; the
 * agent tool carries only the Conversation DO's stored signed browser session
 * and agent identity. The GitHub connection DO re-verifies both before any
 * consent transition or inspection.
 */

import { readBoundedJsonResponse } from "./http-json"
import type { AuthActor } from "./auth-session"
import type { Env } from "./env"
import {
  agentCredentialConsentPath,
  consentAttemptId,
  consentRequestId,
  githubConsentBrokerURL,
  githubConsentDecisionPath,
  githubConsentPath,
  parseAgentConsentInput,
  parseGithubConsentDecision,
  type AgentConsentInput,
  type GithubConsentCommand,
  type GithubConsentCommandAction,
} from "./agent-credential-consent"
import { githubBrokerPrefix, type GithubAuthority } from "./agent-github"
import { githubConsentMode, githubConsentPausedResponse } from "./github-consent-mode"
import { captureCredentialConsentSession, readCredentialConsentSession } from "./credential-consent-session"
import { parseConversationKey } from "./tenancy"
import { agentSettingsName, type SettingsHandle } from "./vault"
import { can, type AuthorizedWorkspace } from "./workspace-authorization"

const noStore = { "cache-control": "private, no-store" }
const error = (status: number, message: string, code?: string) =>
  Response.json({ error: message, ...(code ? { code } : {}) }, { status, headers: noStore })

function featureEnabled(env: Env): boolean {
  return githubConsentMode(env) !== "off"
}

function consentBroker(env: Env, agent: { tenantID: string; agentID: string }): SettingsHandle {
  return env.SETTINGS.getByName(githubBrokerPrefix + agentSettingsName(agent))
}

async function sendConsent(
  env: Env,
  agent: { tenantID: string; agentID: string },
  authority: GithubAuthority,
  action: GithubConsentCommandAction,
): Promise<Response> {
  const command: GithubConsentCommand = { authority, action }
  return consentBroker(env, agent).fetch(githubConsentBrokerURL, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(command),
  })
}

function browserAuthority(actor: Extract<AuthActor, { kind: "session" }>, workspace: AuthorizedWorkspace): GithubAuthority {
  return {
    userID: actor.userID,
    sessionID: actor.sessionID,
    home: workspace.agent,
    agentScope: workspace.agentScope,
    expiresAt: Date.now() + 30_000,
  }
}

async function consentDecisionRoute(
  request: Request,
  env: Env,
  workspace: AuthorizedWorkspace,
  authority: GithubAuthority,
): Promise<Response> {
  const value = await readBoundedJsonResponse(new Response(request.body), 2048, 5_000).catch(() => undefined)
  const parsed = parseGithubConsentDecision(value)
  if (!parsed) return error(400, "A request ID and allow, deny or revoke decision are required.")
  if (githubConsentMode(env) === "paused" && parsed.decision !== "revoke") {
    return githubConsentPausedResponse("GitHub inspection is paused; only owner history review and revoke are available.")
  }
  const action: GithubConsentCommandAction = parsed.decision === "revoke"
    ? { method: "CONSENT_REVOKE", requestId: parsed.requestId }
    : { method: "CONSENT_DECISION", requestId: parsed.requestId, decision: parsed.decision }
  return sendConsent(env, workspace.agent, authority, action)
}

/** Browser owner routes: list consent status/history and allow/deny/revoke once. */
export async function agentCredentialConsentRoute(
  request: Request,
  env: Env,
  actor: Extract<AuthActor, { kind: "session" }>,
  workspace: AuthorizedWorkspace,
): Promise<Response> {
  if (!featureEnabled(env)) return error(404, "Not found.")
  if (!can(workspace, "github.manage")) return error(403, "Only an active workspace owner can manage credential consent.")
  const url = new URL(request.url)
  if (url.search) return error(400, "This route takes no parameters.")
  const authority = browserAuthority(actor, workspace)
  if (url.pathname === githubConsentPath && request.method === "GET") {
    return sendConsent(env, workspace.agent, authority, { method: "CONSENT_LIST" })
  }
  if (url.pathname === githubConsentDecisionPath && request.method === "POST") {
    return consentDecisionRoute(request, env, workspace, authority)
  }
  return error(404, "Not found.")
}

/** Conversation DO port for the agent's fixed github.repository.inspect tool. */
export async function handleAgentCredentialConsent(input: {
  env: Env
  conversationKey: string | undefined
  storage: { get<T>(key: string): Promise<T | undefined> }
  body: string
}): Promise<Response> {
  const mode = githubConsentMode(input.env)
  if (mode === "off") return error(404, "Not found.")
  if (mode === "paused") return githubConsentPausedResponse()
  const agent = parseConversationKey(input.conversationKey)
  if (!agent) return error(403, "This conversation is not bound to an agent.")
  const session = await readCredentialConsentSession(input.env, input.conversationKey, input.storage)
  if (!session) {
    return error(403, "A signed-in owner session is required for this conversation. Sign in to Work, open this conversation and send a message first.", "owner_session_required")
  }
  let value: unknown
  try {
    value = JSON.parse(input.body)
  } catch {
    return error(400, "Invalid credential consent request.")
  }
  const parsed = parseAgentConsentInput(value)
  if (!parsed) return error(400, "Invalid credential consent request.")
  const authority: GithubAuthority = {
    userID: session.userID,
    sessionID: session.sessionID,
    home: agent,
    agentScope: session.agentScope,
    expiresAt: Math.min(session.expiresAt, Date.now() + 30_000),
  }
  return sendConsent(input.env, agent, authority, agentAction(parsed, session.expiresAt))
}

function agentAction(parsed: AgentConsentInput, sessionExpiresAt: number): GithubConsentCommandAction {
  switch (parsed.action) {
    case "discover":
      return { method: "CONSENT_DISCOVER" }
    case "request":
      return {
        method: "CONSENT_REQUEST",
        sessionExpiresAt,
        ref: parsed.ref,
        operation: parsed.operation,
        resource: parsed.resource,
        requestId: consentRequestId(),
      }
    case "status":
      return { method: "CONSENT_STATUS", requestId: parsed.requestId }
    case "use":
      return {
        method: "CONSENT_USE",
        requestId: parsed.requestId,
        operationId: parsed.operationId,
        attemptId: consentAttemptId(),
      }
    case "release":
      return { method: "CONSENT_RELEASE", requestId: parsed.requestId }
  }
}

export { agentCredentialConsentPath, captureCredentialConsentSession }
