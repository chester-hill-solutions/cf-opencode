/** GET /api/limits: named quota state for tenant/agent callers and operators. */

import type { AuthActor } from "./auth-session"
import { defaultAgentID } from "./auth-session"
import type { ApiKeyScope } from "./api-keys"
import type { Env } from "./env"
import { asQuotaDatabase, getQuotaLimitsView } from "./tenancy-quota-integration"
import { getQuotaLeaseOverview } from "./tenancy-quota-leases"
import { quotaUnavailableResponse } from "./tenancy-quota"
import { agentBelongsToTenant, validTenantID, type AgentRef } from "./tenancy"

const noStore = { "cache-control": "private, no-store" }

function unavailable(reason: string): Response {
  return Response.json({
    ok: false,
    code: "quota_unavailable",
    error: "quota authority unavailable",
    detail: reason,
  }, { status: 503, headers: noStore })
}

async function registeredAgent(env: Env, tenantID: string, requested: string | null): Promise<AgentRef | Response> {
  if (!env.TENANCY) return unavailable("tenancy database is not configured")
  const tenant = await env.TENANCY.prepare("SELECT id FROM tenants WHERE id = ?1").bind(tenantID)
    .first<{ id: string }>()
  if (!tenant) return Response.json({ error: "not found" }, { status: 404, headers: noStore })
  const agentID = requested ?? await defaultAgentID(env.TENANCY, tenantID)
  if (!agentID) return Response.json({ error: "not found" }, { status: 404, headers: noStore })
  const agent = { tenantID, agentID }
  if (!await agentBelongsToTenant(env.TENANCY, agent)) {
    return Response.json({ error: "conversation is outside this key's scope", code: "conversation_scope_denied" }, { status: 403, headers: noStore })
  }
  return agent
}

async function operatorLimitsAgent(env: Env, url: URL, requested: string | null): Promise<AgentRef | Response> {
  const tenantID = url.searchParams.get("tenantID")
  if (!tenantID || !validTenantID(tenantID)) {
    return Response.json({ error: "tenantID is required" }, { status: 400, headers: noStore })
  }
  return registeredAgent(env, tenantID, requested)
}

async function apiKeyLimitsAgent(env: Env, scope: ApiKeyScope, requested: string | null): Promise<AgentRef | Response> {
  if (scope.kind === "tenant") return registeredAgent(env, scope.tenantID, requested)
  if (requested !== null && requested !== scope.agentID) {
    return Response.json({ error: "conversation is outside this key's scope", code: "conversation_scope_denied" }, { status: 403, headers: noStore })
  }
  const agent = { tenantID: scope.tenantID, agentID: scope.agentID ?? "" }
  if (!env.TENANCY || !validTenantID(agent.agentID) ||
    !await agentBelongsToTenant(env.TENANCY, agent)) {
    return Response.json({ error: "not found", code: "key_not_found" }, { status: 404, headers: noStore })
  }
  return agent
}

function sessionLimitsAgent(actor: Extract<AuthActor, { kind: "session" }>, requested: string | null): AgentRef | Response {
  if (!actor.binding) {
    return Response.json({ error: "session is not bound to a tenant", code: "tenant_scope_required" }, { status: 403, headers: noStore })
  }
  const agent = { tenantID: actor.binding.tenantID, agentID: actor.binding.agentID }
  if (requested !== null && requested !== agent.agentID) {
    return Response.json({ error: "conversation is outside this session's scope", code: "conversation_scope_denied" }, { status: 403, headers: noStore })
  }
  return agent
}

async function resolveLimitsActor(env: Env, url: URL, requested: string | null, actor: AuthActor): Promise<AgentRef | Response> {
  if (actor.kind === "operator") return operatorLimitsAgent(env, url, requested)
  if (actor.kind === "apiKey") return apiKeyLimitsAgent(env, actor.principal.scope, requested)
  return sessionLimitsAgent(actor, requested)
}

export async function resolveLimitsAgent(env: Env, url: URL, actor: AuthActor): Promise<AgentRef | Response> {
  const requested = url.searchParams.get("agentID")
  if (requested !== null && !validTenantID(requested)) {
    return Response.json({ error: "invalid agentID" }, { status: 400, headers: noStore })
  }
  if (!env.TENANCY) return unavailable("tenancy database is not configured")
  try {
    return await resolveLimitsActor(env, url, requested, actor)
  } catch {
    return unavailable("tenancy database is unavailable")
  }
}

export async function withUsageLimits(env: Env, agent: AgentRef, response: Response): Promise<Response> {
  if (!response.ok) return response
  const limits = await limitsForAgent(env, agent)
  if (limits.kind === "unavailable") {
    return Response.json({ error: "quota authority unavailable", code: "quota_unavailable" }, { status: 503, headers: noStore })
  }
  let body: Record<string, unknown>
  try { body = await response.json() as Record<string, unknown> } catch {
    return Response.json({ error: "Usage is unavailable." }, { status: 503, headers: noStore })
  }
  return Response.json(
    { ...body, limits: limits.kind === "ok" ? limits.limits : { configured: false, reason: limits.reason } },
    { headers: noStore },
  )
}

export async function limitsApiRoute(request: Request, env: Env, url: URL, actor: AuthActor): Promise<Response> {
  if (request.method !== "GET") return Response.json({ error: "method not allowed" }, { status: 405, headers: { allow: "GET" } })
  return limitsRoute(env, url, actor)
}

export async function operatorLeasesRoute(env: Env): Promise<Response> {
  const db = asQuotaDatabase(env.TENANCY)
  if (!db) return quotaUnavailableResponse()
  const overview = await getQuotaLeaseOverview(db)
  if (overview.kind !== "ok") return quotaUnavailableResponse()
  return Response.json({
    cap: overview.overview.cap,
    active: overview.overview.active,
    account: overview.overview.account,
  }, { headers: noStore })
}

export async function limitsRoute(env: Env, url: URL, actor: AuthActor): Promise<Response> {
  const db = asQuotaDatabase(env.TENANCY)
  if (!db) return unavailable("tenancy database is not configured")
  const agent = await resolveLimitsAgent(env, url, actor)
  if (agent instanceof Response) return agent
  const result = await getQuotaLimitsView(db, agent, { now: Date.now() })
  if (result.kind === "ok") return Response.json(result.view, { headers: noStore })
  return unavailable(result.reason)
}

export async function limitsForAgent(env: Env, agent: AgentRef, now = Date.now()): Promise<
  { kind: "ok"; limits: unknown } | { kind: "unconfigured"; reason: string } | { kind: "unavailable"; reason: string }
> {
  const db = asQuotaDatabase(env.TENANCY)
  if (!db) return { kind: "unavailable", reason: "tenancy database is not configured" }
  const result = await getQuotaLimitsView(db, agent, { now })
  if (result.kind === "ok") return { kind: "ok", limits: result.view.limits }
  return result
}