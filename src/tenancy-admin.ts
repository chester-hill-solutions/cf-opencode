/**
 * Operator provisioning for tenants, agents and Slack channel bindings.
 *
 * This is the bounded admin surface R1-5 needs before the Workspace/Agents
 * screens exist: JSON over the existing /api bearer until R1-6 adds per-tenant
 * tokens. It writes identity only; agent configuration stays in Settings.
 */

import { parseObjectJson } from "./http-json"
import { logEvent } from "./log"
import { validTenantID, type TenancyDatabase } from "./tenancy"
import { authorizeApiToken, safeDecode } from "./worker-routes"

export interface TenancyAdminEnv {
  TENANCY?: TenancyDatabase
  API_TOKEN?: string
}

interface TenantRow {
  id: string
  slack_team_id: string
  name: string
  created_at: number
}

interface AgentRow {
  id: string
  tenant_id: string
  name: string
  workspace_repo: string | null
  workspace_branch: string | null
  model: string | null
  created_at: number
}

interface ChannelRow {
  slack_team_id: string
  channel_id: string
  agent_id: string
  created_at: number
}

const badRequest = (error: string) => Response.json({ error }, { status: 400 })
const notFound = () => Response.json({ error: "not found" }, { status: 404 })
const conflict = (error: string) => Response.json({ error }, { status: 409 })
const methodNotAllowed = (allow: string) =>
  new Response("method not allowed", { status: 405, headers: { allow } })

function database(env: TenancyAdminEnv): TenancyDatabase | undefined {
  return env.TENANCY
}

function text(value: unknown, max = 200): string | undefined {
  return typeof value === "string" && value.length > 0 && value.length <= max ? value : undefined
}

/** Slack team and channel ids share one boring alphabet with tenant ids. */
function slackID(value: unknown): string | undefined {
  const id = text(value, 64)
  return id && /^[a-z0-9][a-z0-9_-]*$/i.test(id) ? id : undefined
}

function optionalField(value: unknown, max = 512): { ok: true; value?: string } | { ok: false } {
  if (value === undefined) return { ok: true }
  const parsed = text(value, max)
  return parsed ? { ok: true, value: parsed } : { ok: false }
}

function tenantView(row: TenantRow) {
  return { id: row.id, slackTeamID: row.slack_team_id, name: row.name, createdAt: row.created_at }
}

function agentView(row: AgentRow) {
  return {
    id: row.id, tenantID: row.tenant_id, name: row.name,
    ...(row.workspace_repo ? { workspaceRepo: row.workspace_repo } : {}),
    ...(row.workspace_branch ? { workspaceBranch: row.workspace_branch } : {}),
    ...(row.model ? { model: row.model } : {}),
    createdAt: row.created_at,
  }
}

function channelView(row: ChannelRow) {
  return { slackTeamID: row.slack_team_id, channelID: row.channel_id, agentID: row.agent_id, createdAt: row.created_at }
}

/**
 * Handle /api/tenants and /api/agents requests, or return undefined so the
 * caller can keep its ordinary route table.
 */
export async function tenancyAdminRoute(
  request: Request,
  env: TenancyAdminEnv,
  url: URL,
): Promise<Response | undefined> {
  const parts = url.pathname.split("/").filter(Boolean)
  const section = parts[1]
  if (parts[0] !== "api" || (section !== "tenants" && section !== "agents")) return undefined
  const denied = authorizeApiToken(request, env)
  if (denied) return denied
  const db = database(env)
  if (!db) return Response.json({ error: "tenancy database is not configured" }, { status: 503 })
  try {
    return section === "tenants"
      ? await tenantsRoute(request, db, parts)
      : await agentsRoute(request, db, url, parts)
  } catch {
    logEvent("tenancy.admin.failed", { route: parts.slice(1, 3).join("/") })
    return Response.json({ error: "tenancy database operation failed" }, { status: 503 })
  }
}

async function tenantsRoute(request: Request, db: TenancyDatabase, parts: string[]): Promise<Response> {
  if (parts.length !== 2) return notFound()
  if (request.method === "GET") {
    const { results } = await db.prepare(
      "SELECT id, slack_team_id, name, created_at FROM tenants ORDER BY created_at, id",
    ).bind().all<TenantRow>()
    return Response.json({ tenants: results.map(tenantView) })
  }
  if (request.method === "POST") return createTenant(request, db)
  return methodNotAllowed("GET, POST")
}

async function createTenant(request: Request, db: TenancyDatabase): Promise<Response> {
  const parsed = await parseObjectJson(request)
  if (!parsed.ok) return badRequest(parsed.error)
  const { id } = parsed.value
  const slackTeamID = slackID(parsed.value.slackTeamID)
  const name = text(parsed.value.name)
  if (typeof id !== "string" || !validTenantID(id)) return badRequest("id must match ^[a-z0-9][a-z0-9_-]{0,63}$")
  if (!slackTeamID) return badRequest("slackTeamID is required")
  if (!name) return badRequest("name is required")
  const existing = await db.prepare(
    "SELECT id, slack_team_id, name, created_at FROM tenants WHERE id = ?1 OR slack_team_id = ?2",
  ).bind(id, slackTeamID).first<TenantRow>()
  if (existing) {
    const same = existing.id === id && existing.slack_team_id === slackTeamID && existing.name === name
    return same ? Response.json({ tenant: tenantView(existing), created: false }) : conflict("tenant id or Slack team already exists")
  }
  const createdAt = Date.now()
  await db.prepare("INSERT INTO tenants (id, slack_team_id, name, created_at) VALUES (?1, ?2, ?3, ?4)")
    .bind(id, slackTeamID, name, createdAt).run()
  logEvent("tenancy.admin.tenant", { action: "create", tenantID: id })
  return Response.json({ tenant: { id, slackTeamID, name, createdAt }, created: true }, { status: 201 })
}

async function agentsRoute(request: Request, db: TenancyDatabase, url: URL, parts: string[]): Promise<Response> {
  return parts.length === 2
    ? collectionRoute(request, db, url)
    : channelRoute(request, db, url, parts)
}

async function collectionRoute(request: Request, db: TenancyDatabase, url: URL): Promise<Response> {
  if (request.method === "GET") return listAgents(db, url)
  if (request.method === "POST") return createAgent(request, db)
  return methodNotAllowed("GET, POST")
}

async function channelRoute(request: Request, db: TenancyDatabase, url: URL, parts: string[]): Promise<Response> {
  const agentID = safeDecode(parts[2] ?? "")
  if (!agentID || parts.length !== 4 || parts[3] !== "channels") return notFound()
  if (request.method === "GET") return listChannels(db, agentID)
  if (request.method === "PUT") return bindChannel(request, db, agentID)
  if (request.method === "DELETE") return unbindChannel(db, url, agentID)
  return methodNotAllowed("GET, PUT, DELETE")
}

async function listAgents(db: TenancyDatabase, url: URL): Promise<Response> {
  const tenantID = url.searchParams.get("tenantID")
  if (tenantID !== null && !validTenantID(tenantID)) return badRequest("invalid tenantID")
  const columns = "id, tenant_id, name, workspace_repo, workspace_branch, model, created_at"
  const statement = tenantID
    ? db.prepare(`SELECT ${columns} FROM agents WHERE tenant_id = ?1 ORDER BY created_at, id`).bind(tenantID)
    : db.prepare(`SELECT ${columns} FROM agents ORDER BY created_at, id`).bind()
  const { results } = await statement.all<AgentRow>()
  return Response.json({ agents: results.map(agentView) })
}

interface AgentInput {
  id: string
  tenantID: string
  name: string
  workspaceRepo?: string
  workspaceBranch?: string
  model?: string
}

function agentInput(value: Record<string, unknown>): AgentInput | Response {
  const { id, tenantID } = value
  if (typeof id !== "string" || !validTenantID(id)) return badRequest("id must match ^[a-z0-9][a-z0-9_-]{0,63}$")
  if (typeof tenantID !== "string" || !validTenantID(tenantID)) return badRequest("tenantID must match ^[a-z0-9][a-z0-9_-]{0,63}$")
  const name = text(value.name)
  if (!name) return badRequest("name is required")
  const repo = optionalField(value.workspaceRepo)
  const branch = optionalField(value.workspaceBranch, 256)
  const model = optionalField(value.model, 200)
  if (!repo.ok || !branch.ok || !model.ok) return badRequest("optional fields must be non-empty strings")
  return { id, tenantID, name, workspaceRepo: repo.value, workspaceBranch: branch.value, model: model.value }
}

function sameAgent(row: AgentRow, input: AgentInput): boolean {
  return row.tenant_id === input.tenantID && row.name === input.name &&
    (row.workspace_repo ?? undefined) === input.workspaceRepo &&
    (row.workspace_branch ?? undefined) === input.workspaceBranch &&
    (row.model ?? undefined) === input.model
}

async function createAgent(request: Request, db: TenancyDatabase): Promise<Response> {
  const parsed = await parseObjectJson(request)
  if (!parsed.ok) return badRequest(parsed.error)
  const input = agentInput(parsed.value)
  if (input instanceof Response) return input
  const tenant = await db.prepare("SELECT id FROM tenants WHERE id = ?1").bind(input.tenantID).first<{ id: string }>()
  if (!tenant) return Response.json({ error: "tenant not found" }, { status: 404 })
  const existing = await db.prepare(
    "SELECT id, tenant_id, name, workspace_repo, workspace_branch, model, created_at FROM agents WHERE id = ?1",
  ).bind(input.id).first<AgentRow>()
  if (existing) {
    return sameAgent(existing, input)
      ? Response.json({ agent: agentView(existing), created: false })
      : conflict("agent id already exists")
  }
  const row: AgentRow = {
    id: input.id, tenant_id: input.tenantID, name: input.name,
    workspace_repo: input.workspaceRepo ?? null, workspace_branch: input.workspaceBranch ?? null,
    model: input.model ?? null, created_at: Date.now(),
  }
  await db.prepare(`INSERT INTO agents (id, tenant_id, name, workspace_repo, workspace_branch, model, created_at)
    VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)`)
    .bind(row.id, row.tenant_id, row.name, row.workspace_repo, row.workspace_branch, row.model, row.created_at).run()
  logEvent("tenancy.admin.agent", { action: "create", agentID: input.id })
  return Response.json({ agent: agentView(row), created: true }, { status: 201 })
}

async function listChannels(db: TenancyDatabase, agentID: string): Promise<Response> {
  if (!validTenantID(agentID)) return badRequest("invalid agent id")
  const agent = await db.prepare("SELECT id FROM agents WHERE id = ?1").bind(agentID).first<{ id: string }>()
  if (!agent) return notFound()
  const { results } = await db.prepare(
    "SELECT slack_team_id, channel_id, agent_id, created_at FROM channel_bindings WHERE agent_id = ?1 ORDER BY created_at, channel_id",
  ).bind(agentID).all<ChannelRow>()
  return Response.json({ channels: results.map(channelView) })
}

async function bindChannel(request: Request, db: TenancyDatabase, agentID: string): Promise<Response> {
  if (!validTenantID(agentID)) return badRequest("invalid agent id")
  const parsed = await parseObjectJson(request)
  if (!parsed.ok) return badRequest(parsed.error)
  const channelID = slackID(parsed.value.channelID)
  if (!channelID) return badRequest("channelID is required")
  const agent = await db.prepare(
    `SELECT a.id AS agent_id, t.slack_team_id AS slack_team_id
       FROM agents a JOIN tenants t ON t.id = a.tenant_id WHERE a.id = ?1`,
  ).bind(agentID).first<{ agent_id: string; slack_team_id: string }>()
  if (!agent) return notFound()
  const existing = await db.prepare(
    "SELECT agent_id, created_at FROM channel_bindings WHERE slack_team_id = ?1 AND channel_id = ?2",
  ).bind(agent.slack_team_id, channelID).first<{ agent_id: string; created_at: number }>()
  if (existing) {
    return existing.agent_id === agentID
      ? Response.json({ channel: { slackTeamID: agent.slack_team_id, channelID, agentID, createdAt: existing.created_at }, created: false })
      : conflict("Slack channel is already bound to another agent")
  }
  const createdAt = Date.now()
  await db.prepare("INSERT INTO channel_bindings (slack_team_id, channel_id, agent_id, created_at) VALUES (?1, ?2, ?3, ?4)")
    .bind(agent.slack_team_id, channelID, agentID, createdAt).run()
  logEvent("tenancy.admin.channel", { action: "bind", agentID })
  return Response.json({ channel: { slackTeamID: agent.slack_team_id, channelID, agentID, createdAt }, created: true }, { status: 201 })
}

async function unbindChannel(db: TenancyDatabase, url: URL, agentID: string): Promise<Response> {
  if (!validTenantID(agentID)) return badRequest("invalid agent id")
  const channelID = slackID(url.searchParams.get("channelID"))
  if (!channelID) return badRequest("channelID is required")
  await db.prepare("DELETE FROM channel_bindings WHERE agent_id = ?1 AND channel_id = ?2").bind(agentID, channelID).run()
  return new Response(null, { status: 204 })
}
