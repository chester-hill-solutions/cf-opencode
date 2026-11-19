import { jsonError, operatorAuthorize } from "./api-json"
import type { Env } from "./env"
import { agentChannelsRoute } from "./agent-channels"
import { parseObjectJson } from "./http-json"
import { safeDecode } from "./worker-routes"
import { validTenantID, type TenancyDatabase } from "./tenancy"
import { workspaceID } from "./vault"
import {
  parseAgentID,
  parseCreateAgent,
  parseTenantID,
  parseUpdateAgent,
  type CreateAgentInput,
  type Parsed,
  type UpdateAgentInput,
} from "./agent-records"

type Resolution =
  | { name: string }
  | { status: 404 | 503; error: string; code: string }

interface AgentRow {
  id: string
  tenant_id: string
  name: string
  description: string | null
  enabled: number
  is_default: number
  created_at: number
  updated_at: number
}

interface AgentRecord {
  id: string
  tenant: string
  name: string
  description?: string
  enabled: boolean
  default: boolean
  createdAt: number
  updatedAt: number
}

function matchesAgentSettingsRoute(parts: string[]): boolean {
  return parts.length === 5 && parts[1] === "api" && parts[2] === "agents" && parts[4] === "settings"
}

function methodAllowed(method: string): boolean {
  return method === "GET" || method === "PUT" || method === "POST"
}

async function resolveSettingsName(agentID: string, tenancy: TenancyDatabase | undefined): Promise<Resolution> {
  if (!tenancy) {
    return agentID === "default"
      ? { name: "global" }
      : { status: 503, error: "tenancy is not configured", code: "TENANCY_UNAVAILABLE" }
  }
  try {
    const row = await tenancy.prepare("SELECT tenant_id FROM agents WHERE id = ?1").bind(agentID)
      .first<{ tenant_id: string }>()
    if (!row) return { status: 404, error: "unknown agent", code: "UNKNOWN_AGENT" }
    if (!validTenantID(row.tenant_id)) {
      return { status: 503, error: "tenancy is unavailable", code: "TENANCY_UNAVAILABLE" }
    }
    return { name: row.tenant_id === "default" && agentID === "default"
      ? "global"
      : `tenant:${row.tenant_id}:agent:${agentID}` }
  } catch {
    return { status: 503, error: "tenancy is unavailable", code: "TENANCY_UNAVAILABLE" }
  }
}

function validationError(result: { ok: false; code: string; error: string }): Response {
  return jsonError(result.error, result.code, 400)
}

function agentRecord(row: AgentRow): AgentRecord {
  return {
    id: row.id,
    tenant: row.tenant_id,
    name: row.name,
    ...(row.description === null ? {} : { description: row.description }),
    enabled: row.enabled === 1,
    default: row.is_default === 1,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

async function readAgent(tenancy: NonNullable<Env["TENANCY"]>, id: string): Promise<AgentRow | null> {
  return tenancy.prepare(
    `SELECT id, tenant_id, name, description, enabled, is_default, created_at, updated_at
       FROM agents WHERE id = ?1`,
  ).bind(id).first<AgentRow>()
}

function tenancyUnavailable(): Response {
  return jsonError("tenancy is unavailable", "TENANCY_UNAVAILABLE", 503)
}

async function parseBody(request: Request): Promise<Parsed<Record<string, unknown>>> {
  const parsed = await parseObjectJson(request)
  return parsed.ok
    ? parsed
    : { ok: false, error: "body must be an object", code: "INVALID_BODY" }
}

async function createAgent(
  request: Request,
  env: Pick<Env, "TENANCY" | "WORKSPACE_ID">,
): Promise<Response> {
  if (!env.TENANCY) return tenancyUnavailable()
  const raw = await parseBody(request)
  if (!raw.ok) return validationError(raw)
  const parsed = parseCreateAgent(raw.value)
  if (!parsed.ok) return validationError(parsed)
  return insertAgent(env.TENANCY, parsed.value, workspaceID(env))
}

async function insertAgent(
  tenancy: NonNullable<Env["TENANCY"]>,
  input: CreateAgentInput,
  defaultTenant: string,
): Promise<Response> {
  const tenant = input.tenant ?? defaultTenant
  const tenantResult = parseTenantID(tenant)
  if (!tenantResult.ok) return validationError(tenantResult)
  const now = Date.now()
  await tenancy.prepare(
    "INSERT OR IGNORE INTO tenants (id, slack_team_id, name, created_at) VALUES (?, 'local:'||?, ?, ?)",
  ).bind(tenant, tenant, tenant, now).run()
  // Check before demoting: a duplicate id must not clear the tenant's default.
  if (await readAgent(tenancy, input.id)) return jsonError("agent already exists", "AGENT_EXISTS", 409)
  if (input.default === true) {
    await tenancy.prepare("UPDATE agents SET is_default=0 WHERE tenant_id=?").bind(tenant).run()
  }
  const result = await tenancy.prepare(
    `INSERT INTO agents (id, tenant_id, name, description, enabled, is_default, created_at, updated_at)
     VALUES (?, ?, ?, ?, 1, ?, ?, ?) ON CONFLICT(id) DO NOTHING`,
  ).bind(input.id, tenant, input.name, input.description ?? null, input.default === true ? 1 : 0, now, now).run()
  if (result.meta?.changes !== 1) return jsonError("agent already exists", "AGENT_EXISTS", 409)
  const row = await readAgent(tenancy, input.id)
  return Response.json({ agent: row ? agentRecord(row) : null }, { status: 201 })
}

async function listAgents(request: Request, env: Pick<Env, "TENANCY">): Promise<Response> {
  if (!env.TENANCY) return tenancyUnavailable()
  const tenant = new URL(request.url).searchParams.get("tenant")
  if (tenant !== null) {
    const parsed = parseTenantID(tenant)
    if (!parsed.ok) return validationError(parsed)
  }
  const result = tenant === null
    ? await env.TENANCY.prepare(
      `SELECT id, tenant_id, name, description, enabled, is_default, created_at, updated_at
         FROM agents ORDER BY created_at DESC, id ASC`,
    ).bind().all<AgentRow>()
    : await env.TENANCY.prepare(
      `SELECT id, tenant_id, name, description, enabled, is_default, created_at, updated_at
         FROM agents WHERE tenant_id=? ORDER BY created_at DESC, id ASC`,
    ).bind(tenant).all<AgentRow>()
  return Response.json({ agents: (result.results ?? []).map(agentRecord) })
}

async function getAgent(id: string, env: Pick<Env, "TENANCY">): Promise<Response> {
  if (!env.TENANCY) return tenancyUnavailable()
  const row = await readAgent(env.TENANCY, id)
  return row
    ? Response.json({ agent: agentRecord(row) })
    : jsonError("unknown agent", "UNKNOWN_AGENT", 404)
}

async function updateAgent(request: Request, id: string, env: Pick<Env, "TENANCY">): Promise<Response> {
  if (!env.TENANCY) return tenancyUnavailable()
  const row = await readAgent(env.TENANCY, id)
  if (!row) return jsonError("unknown agent", "UNKNOWN_AGENT", 404)
  const raw = await parseBody(request)
  if (!raw.ok) return validationError(raw)
  const parsed = parseUpdateAgent(raw.value)
  if (!parsed.ok) return validationError(parsed)
  return writeAgentUpdate(env.TENANCY, id, row.tenant_id, parsed.value)
}

async function writeAgentUpdate(
  tenancy: NonNullable<Env["TENANCY"]>,
  id: string,
  tenant: string,
  input: UpdateAgentInput,
): Promise<Response> {
  if (input.default === true) {
    await tenancy.prepare("UPDATE agents SET is_default=0 WHERE tenant_id=?").bind(tenant).run()
  }
  const assignments: string[] = ["updated_at=?"]
  const values: unknown[] = [Date.now()]
  if (input.name !== undefined) { assignments.push("name=?"); values.push(input.name) }
  if (input.description !== undefined) { assignments.push("description=?"); values.push(input.description) }
  if (input.enabled !== undefined) { assignments.push("enabled=?"); values.push(input.enabled ? 1 : 0) }
  if (input.default !== undefined) { assignments.push("is_default=?"); values.push(input.default ? 1 : 0) }
  values.push(id)
  await tenancy.prepare(`UPDATE agents SET ${assignments.join(", ")} WHERE id=?`).bind(...values).run()
  const row = await readAgent(tenancy, id)
  return row ? Response.json({ agent: agentRecord(row) }) : jsonError("unknown agent", "UNKNOWN_AGENT", 404)
}

async function deleteAgent(id: string, env: Pick<Env, "TENANCY">): Promise<Response> {
  if (!env.TENANCY) return tenancyUnavailable()
  const row = await readAgent(env.TENANCY, id)
  if (!row) return jsonError("unknown agent", "UNKNOWN_AGENT", 404)
  if (row.is_default === 1) return jsonError("cannot delete the default agent", "CANNOT_DELETE_DEFAULT", 409)
  // Do not rely on an FK pragma being set on this connection.
  await env.TENANCY.prepare("DELETE FROM channel_bindings WHERE agent_id=?").bind(id).run()
  await env.TENANCY.prepare("DELETE FROM agents WHERE id=?").bind(id).run()
  return Response.json({ ok: true, retained: ["settings", "conversations", "checkpoints"] })
}

async function identityRoute(request: Request, env: Env, parts: string[]): Promise<Response> {
  const parsedID = parseAgentID(safeDecode(parts[3] ?? ""))
  if (!parsedID.ok) return validationError(parsedID)
  const id = parsedID.value
  if (parts.length !== 4) return jsonError("not found", "NOT_FOUND", 404)
  if (request.method === "GET") return getAgent(id, env)
  if (request.method === "PUT") return updateAgent(request, id, env)
  if (request.method === "DELETE") return deleteAgent(id, env)
  return Response.json({ error: "method not allowed" }, { status: 405, headers: { allow: "GET, PUT, DELETE" } })
}

type AgentRouteKind = "collection" | "agent" | "settings" | "channels"

function routeKind(parts: string[]): AgentRouteKind | undefined {
  if (parts[1] !== "api" || parts[2] !== "agents") return undefined
  if (parts.length === 3) return "collection"
  if (matchesAgentSettingsRoute(parts)) return "settings"
  if (parts[4] === "channels" && (parts.length === 5 || parts.length === 7)) return "channels"
  if (parts.length === 4) return "agent"
  return undefined
}

async function identityRequest(
  request: Request,
  env: Env,
  parts: string[],
  kind: AgentRouteKind,
): Promise<Response> {
  if (kind === "collection" && request.method === "GET") return listAgents(request, env)
  if (kind === "collection" && request.method === "POST") return createAgent(request, env)
  if (kind === "collection") {
    return Response.json({ error: "method not allowed" }, { status: 405, headers: { allow: "GET, POST" } })
  }
  return identityRoute(request, env, parts)
}

async function settingsRoute(request: Request, env: Env, parts: string[]): Promise<Response> {
  const agentID = parseAgentID(safeDecode(parts[3] ?? ""))
  if (!agentID.ok) return validationError(agentID)
  const resolution = await resolveSettingsName(agentID.value, env.TENANCY)
  if (!("name" in resolution)) {
    return jsonError(resolution.error, resolution.code, resolution.status)
  }
  const settings = env.SETTINGS.getByName(resolution.name)
  if (request.method === "GET") return settings.fetch("https://settings/get")
  const parsed = await parseObjectJson(request)
  if (!parsed.ok) return Response.json({ error: parsed.error }, { status: 400 })
  return settings.fetch("https://settings/put", { method: "POST", body: JSON.stringify(parsed.value) })
}

export async function agentsRoute(
  request: Request,
  env: Env,
  parts: string[],
): Promise<Response | undefined> {
  const kind = routeKind(parts)
  if (!kind) return undefined
  const denied = operatorAuthorize(request, env.API_TOKEN)
  if (denied) return denied
  if (kind === "settings") {
    if (!methodAllowed(request.method)) {
      return Response.json({ error: "method not allowed" }, { status: 405, headers: { allow: "GET, PUT, POST" } })
    }
    return settingsRoute(request, env, parts)
  }
  try {
    if (kind === "channels") return await agentChannelsRoute(request, env, parts)
    return await identityRequest(request, env, parts, kind)
  } catch {
    return tenancyUnavailable()
  }
}
