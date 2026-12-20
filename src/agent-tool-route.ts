/**
 * Public entry for the agent's own publish tools. The conversation is named by
 * a header, and the Durable Object verifies the container's control token.
 * The master API token is never accepted here.
 */

import { agentCredentialConsentApiPath } from "./agent-credential-consent"
import { KEY_PATTERN, safeDecode } from "./conversation-key"
import type { Env } from "./env"
import { githubConsentMode, githubConsentPausedResponse, requestUsesGithubCredential } from "./github-consent-mode"
import { conversationStub } from "./worker-routes"
import { WORKSPACE_STATUS_AGENT_PATH } from "./workspace-access"

const CREDENTIAL_USE_API = "/api/agent/credential-use"
const AGENT_PATHS = new Set([
  "/api/agent/turn-extension", "/api/agent/triage", "/api/agent/publish", "/api/agent/code-chat", "/api/agent/commit",
  "/api/agent/credential-use", agentCredentialConsentApiPath, `/api${WORKSPACE_STATUS_AGENT_PATH}`,
])

export function isAgentToolRoute(path: string): boolean {
  return AGENT_PATHS.has(path)
}

async function pausedAgentToolResponse(request: Request, env: Env, pathname: string): Promise<Response | undefined> {
  if (githubConsentMode(env) !== "paused") return undefined
  if (pathname === agentCredentialConsentApiPath) return githubConsentPausedResponse()
  if (pathname !== CREDENTIAL_USE_API || !await requestUsesGithubCredential(request)) return undefined
  return githubConsentPausedResponse("Generic GitHub credential use is paused by the operator.")
}

export async function agentToolRoute(request: Request, env: Env): Promise<Response> {
  const key = safeDecode(request.headers.get("x-aboiteau-conversation") ?? "")
  if (!key || !KEY_PATTERN.test(key)) return Response.json({ error: "invalid conversation key" }, { status: 400 })
  const pathname = new URL(request.url).pathname
  const paused = await pausedAgentToolResponse(request, env, pathname)
  if (paused) return paused
  const path = pathname.replace(/^\/api/, "")
  return conversationStub(env, key).fetch(`https://conversation${path}`, {
    method: request.method,
    headers: { authorization: request.headers.get("authorization") ?? "", "content-type": "application/json" },
    ...(request.method === "GET" || request.method === "HEAD" ? {} : { body: request.body }),
  })
}
