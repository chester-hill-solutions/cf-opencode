/**
 * Public entry for the agent's own publish tools. The conversation is named by
 * a header, and the Durable Object verifies the container's control token.
 * The master API token is never accepted here.
 */

import { backend } from "./blood/backend"
import type { Env } from "./env"
import { conversationStub } from "./worker-routes"

export function isAgentToolRoute(path: string): boolean {
  return backend.agentToolRouteMatches(path)
}

export function agentToolRoute(request: Request, env: Env): Promise<Response> {
  const plan = backend.agentToolRouteKey(request.headers.get("x-aboiteau-conversation") ?? "")
  if ("status" in plan) return Promise.resolve(Response.json(plan.body, { status: plan.status }))
  const target = backend.agentToolRouteTarget(new URL(request.url).pathname)
  return conversationStub(env, plan.key).fetch(target, {
    method: request.method,
    headers: { authorization: request.headers.get("authorization") ?? "", "content-type": "application/json" },
    ...(backend.agentToolRouteOmitBody(request.method, false) || backend.agentToolRouteOmitBody(request.method, true)
      ? {} : { body: request.body }),
  })
}
