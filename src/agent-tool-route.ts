/**
 * Public entry for the agent's own publish tools. The conversation is named by
 * a header, and the Durable Object verifies the container's control token.
 * The master API token is never accepted here.
 */

import { agentCredentialConsentApiPath } from "./agent-credential-consent"
import { KEY_PATTERN, safeDecode } from "./conversation-key"
import type { Env } from "./env"
import { conversationStub } from "./worker-routes"
import { WORKSPACE_STATUS_AGENT_PATH } from "./workspace-access"

const AGENT_PATHS = new Set([
  "/api/agent/triage", "/api/agent/publish", "/api/agent/code-chat", "/api/agent/commit",
  "/api/agent/credential-use", agentCredentialConsentApiPath, `/api${WORKSPACE_STATUS_AGENT_PATH}`,
])

export function isAgentToolRoute(path: string): boolean {
  return AGENT_PATHS.has(path)
}

export function agentToolRoute(request: Request, env: Env): Promise<Response> {
  const key = safeDecode(request.headers.get("x-aboiteau-conversation") ?? "")
  if (!key || !KEY_PATTERN.test(key)) return Promise.resolve(Response.json({ error: "invalid conversation key" }, { status: 400 }))
  const path = new URL(request.url).pathname.replace(/^\/api/, "")
  return conversationStub(env, key).fetch(`https://conversation${path}`, {
    method: request.method,
    headers: { authorization: request.headers.get("authorization") ?? "", "content-type": "application/json" },
    ...(request.method === "GET" || request.method === "HEAD" ? {} : { body: request.body }),
  })
}
