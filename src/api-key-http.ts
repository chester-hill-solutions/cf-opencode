/**
 * Tenant-key projections for collection reads and usage. Kept out of the
 * Worker route table so scope math stays with the API-key contract.
 */

import type { ApiKeyPrincipal } from "./api-keys"
import { AGENT_PREFERENCES_PATH } from "./agent-preferences"
import { denialResponse, filterConversationsForScope, insufficientCapability } from "./api-key-scope"
import type { AuthActor } from "./auth-session"
import { defaultAgentID } from "./auth-session"
import type { Env } from "./env"
import { requestPricing } from "./request-pricing"
import { resolveLimitsAgent, withUsageLimits } from "./quota-limits-route"
import { agentBelongsToTenant, validTenantID, type AgentRef } from "./tenancy"
import { agentSettingsName } from "./vault"
import { settingsDo } from "./worker-routes"

type ApiKeyActor = Extract<AuthActor, { kind: "apiKey" }>
type Scope = ApiKeyPrincipal["scope"]
const noStore = { "cache-control": "private, no-store" }

export async function usageRoute(env: Env, url: URL, actor: AuthActor): Promise<Response> {
  if (actor.kind === "apiKey") return scopedKeyUsage(env, url, actor)
  const agent = await resolveLimitsAgent(env, url, actor)
  if (agent instanceof Response) return agent
  const handle = env.SETTINGS.getByName(agentSettingsName(agent))
  const response = await requestPricing(env, path => handle.fetch(`https://settings${path}`)).usage(url)
  return withUsageLimits(env, agent, response)
}

export function conversationListRoute(env: Env, actor: AuthActor): Promise<Response> {
  if (actor.kind === "apiKey") return scopedKeyConversationList(env, actor)
  return settingsDo(env, "/conversations")
}

async function scopedKeyConversationList(env: Env, actor: ApiKeyActor): Promise<Response> {
  const response = await settingsDo(env, "/conversations")
  if (!response.ok) return response
  try {
    const body = await response.json<{ conversations?: unknown }>()
    const entries = Array.isArray(body.conversations) ? body.conversations : []
    const conversations = entries.filter((item): item is { key: string } =>
      Boolean(item && typeof item === "object" && typeof (item as { key?: unknown }).key === "string"))
    return Response.json(
      { conversations: filterConversationsForScope(actor.principal.scope, conversations) },
      { headers: noStore },
    )
  } catch {
    return Response.json({ error: "Conversation registry is unavailable" }, { status: 503 })
  }
}

function validatedAgentRequest(scope: Scope, rawAgentID: string | null): string | null | Response {
  if (rawAgentID === null) return null
  if (!validTenantID(rawAgentID)) return Response.json({ error: "invalid agentID" }, { status: 400 })
  if (scope.kind !== "tenant" && rawAgentID !== scope.agentID) {
    return Response.json({ error: "conversation is outside this key's scope", code: "conversation_scope_denied" }, { status: 403 })
  }
  return rawAgentID
}

async function resolveAgentForScope(env: Env, scope: Scope, rawAgentID: string | null): Promise<AgentRef | Response> {
  if (!env.TENANCY) {
    return Response.json({ error: "tenancy database is not configured", code: "tenancy_unavailable" }, { status: 503 })
  }
  const requested = validatedAgentRequest(scope, rawAgentID)
  if (requested instanceof Response) return requested
  try {
    const agentID = scope.kind === "tenant" ? (requested ?? await defaultAgentID(env.TENANCY, scope.tenantID)) : scope.agentID
    if (!agentID) return Response.json({ error: "not found", code: "key_not_found" }, { status: 404 })
    const agent = { tenantID: scope.tenantID, agentID }
    if (!validTenantID(agentID) || !await agentBelongsToTenant(env.TENANCY, agent)) {
      return Response.json({ error: "conversation is outside this key's scope", code: "conversation_scope_denied" }, { status: 403 })
    }
    return agent
  } catch {
    return Response.json({ error: "tenancy database is unavailable", code: "tenancy_unavailable" }, { status: 503 })
  }
}

async function scopedKeyUsage(env: Env, url: URL, actor: ApiKeyActor): Promise<Response> {
  const agent = await resolveAgentForScope(env, actor.principal.scope, url.searchParams.get("agentID"))
  if (agent instanceof Response) return agent
  const settings = env.SETTINGS.getByName(agentSettingsName(agent))
  const response = await requestPricing(env, path => settings.fetch(`https://settings${path}`)).usage(url)
  return withUsageLimits(env, agent, response)
}

/** Tenant-key preferences: read with a valid key, write only with settings:write. */
export async function apiKeyPreferencesRoute(request: Request, env: Env, url: URL, actor: ApiKeyActor): Promise<Response> {
  if (url.pathname !== AGENT_PREFERENCES_PATH) return Response.json({ error: "not found" }, { status: 404 })
  if (request.method !== "GET" && request.method !== "PUT") {
    return Response.json({ error: "method not allowed" }, { status: 405, headers: { allow: "GET, PUT" } })
  }
  if (request.method === "PUT" && !actor.principal.capabilities.includes("settings:write")) {
    return denialResponse(insufficientCapability("settings:write"))
  }
  const requested = actor.principal.scope.kind === "tenant" ? url.searchParams.get("agentID") : actor.principal.scope.agentID
  const agent = await resolveAgentForScope(env, actor.principal.scope, requested)
  if (agent instanceof Response) return agent
  const settings = env.SETTINGS.getByName(agentSettingsName(agent))
  return settings.fetch("https://settings/preferences", {
    method: request.method,
    ...(request.method === "PUT" ? { headers: { "content-type": "application/json" }, body: await request.text() } : {}),
  })
}
