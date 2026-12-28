/**
 * Public entry for the agent's own publish tools. The conversation is named by
 * a header, and the Durable Object verifies the container's control token.
 * The master API token is never accepted here.
 */

import { agentCredentialConsentApiPath } from "./agent-credential-consent"
import { githubConsentMode, githubConsentPausedResponse, requestUsesGithubCredential } from "./github-consent-mode"
import { agentToolsBackend as backend } from "./blood/api-agent-tools"
import type { Env } from "./env"
import { conversationStub } from "./worker-routes"
import { WORKSPACE_STATUS_AGENT_PATH } from "./workspace-access"

const CREDENTIAL_USE_API = "/api/agent/credential-use"
const AGENT_PATHS = new Set([
  "/api/agent/turn-extension", "/api/agent/triage", "/api/agent/publish", "/api/agent/code-chat", "/api/agent/commit",
  "/api/agent/credential-use", agentCredentialConsentApiPath, `/api${WORKSPACE_STATUS_AGENT_PATH}`,
])

export function isAgentToolRoute(path: string): boolean {
  // Keep the public inventory explicit while Blood covers the original routes.
  if (!AGENT_PATHS.has(path)) return false
  return path === "/api/agent/turn-extension" || path === agentCredentialConsentApiPath || backend.agentToolRouteMatches(path)
}

async function pausedAgentToolResponse(request: Request, env: Env, pathname: string): Promise<Response | undefined> {
  if (githubConsentMode(env) !== "paused") return undefined
  if (pathname === agentCredentialConsentApiPath) return githubConsentPausedResponse()
  if (pathname !== CREDENTIAL_USE_API || !await requestUsesGithubCredential(request)) return undefined
  return githubConsentPausedResponse("Generic GitHub credential use is paused by the operator.")
}

export async function agentToolRoute(request: Request, env: Env): Promise<Response> {
  const plan = backend.agentToolRouteKey(request.headers.get("x-aboiteau-conversation") ?? "")
  if ("status" in plan) return Response.json(plan.body, { status: plan.status })
  const pathname = new URL(request.url).pathname
  const paused = await pausedAgentToolResponse(request, env, pathname)
  if (paused) return paused
  const target = backend.agentToolRouteTarget(pathname)
  return conversationStub(env, plan.key).fetch(target, {
    method: request.method,
    headers: { authorization: request.headers.get("authorization") ?? "", "content-type": "application/json" },
    ...(backend.agentToolRouteOmitBody(request.method, false) || backend.agentToolRouteOmitBody(request.method, true)
      ? {} : { body: request.body }),
  })
}
