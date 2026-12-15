import { bootstrapRoute } from "./workspace-team-route"
/**
 * Operator provisioning for tenants, agents and Slack channel bindings.
 *
 * This is the bounded admin surface R1-5 needs before the Workspace/Agents
 * screens exist: JSON over the operator bearer. Tenant API keys carry the
 * tenant contract and never reach this provisioning surface. It writes
 * identity only; agent configuration stays in Settings.
 */

import { operatorInternetRoute } from "./agent-internet-route"
import { createAuth, type AuthEnv } from "./auth"
import { adminGrantRoute } from "./agent-access-grant"
import { defaultAgentID } from "./auth-session"
import { parseObjectJson } from "./http-json"
import { logEvent } from "./log"
import { SLACK_CLIENT_SECRET_KEY } from "./secret-read-policy"
import { agentBelongsToTenant, changedRows, validTenantID, type AgentRef, type TenancyDatabase } from "./tenancy"
import { validDefaultAgentTenantID } from "./tenant-provisioning"
import { agentSettingsName, type SettingsEnv } from "./vault"
import { authorizeApiToken, safeDecode } from "./worker-routes"

export interface TenancyAdminEnv {
  TENANCY?: TenancyDatabase
  OPERATOR_TOKEN?: string
  /** Agent-scoped Settings DO; the operator vault write needs it. */
  SETTINGS?: SettingsEnv["SETTINGS"]
  /** Auth config for the operator password-reset backstop. */
  BETTER_AUTH_SECRET?: string
  APP_ORIGIN?: string
}

/**
 * Credentials the operator route may write. Deliberately one: adding a name
 * here is the reviewable act, exactly like READABLE_SECRET_KEYS.
 */
const OPERATOR_WRITABLE_SECRET_KEYS: ReadonlySet<string> = new Set([SLACK_CLIENT_SECRET_KEY])

interface TenantRow {
  id: string
  slack_team_id: string | null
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
      ? await tenantsRoute(request, env, db, parts)
      : await agentsRoute(request, db, url, parts)
  } catch {
    logEvent("tenancy.admin.failed", { route: parts.slice(1, 3).join("/") })
    return Response.json({ error: "tenancy database operation failed" }, { status: 503 })
  }
}

async function tenantsRoute(
  request: Request,
  env: TenancyAdminEnv,
  db: TenancyDatabase,
  parts: string[],
): Promise<Response> {
  if (parts.length === 2) return tenantsCollectionRoute(request, db)
  if (parts.join("/") === "api/tenants/default/agents/default/browser-access") return adminGrantRoute(request, env.SETTINGS)
  const tenantID = safeDecode(parts[2] ?? "")
  if (!tenantID || !validTenantID(tenantID)) return badRequest("invalid tenant id")
  if (parts[3] === "workspace") return bootstrapRoute(request, env.SETTINGS, tenantID, parts.slice(4).join("/"))
  return tenantDetailRoute(request, env, db, { tenantID, suffix: parts.slice(3) })
}

async function tenantsCollectionRoute(request: Request, db: TenancyDatabase): Promise<Response> {
  if (request.method === "GET") {
    const { results } = await db.prepare(
      "SELECT id, slack_team_id, name, created_at FROM tenants ORDER BY created_at, id",
    ).bind().all<TenantRow>()
    return Response.json({ tenants: results.map(tenantView) })
  }
  if (request.method === "POST") return createTenant(request, db)
  return methodNotAllowed("GET, POST")
}

async function tenantDetailRoute(
  request: Request,
  env: TenancyAdminEnv,
  db: TenancyDatabase,
  target: { tenantID: string; suffix: string[] },
): Promise<Response> {
  const { tenantID, suffix } = target
  if (suffix.length === 3 && suffix[0] === "agents") {
    const agentID = safeDecode(suffix[1] ?? "")
    if (!validTenantID(agentID)) return badRequest("invalid agent id")
    if (suffix[2] === "internet") return operatorInternetRoute(request, env, db, { tenantID, agentID })
    if (suffix[2] === "budget") return agentBudgetRoute(request, env, db, { tenantID, agentID })
  }
  if (suffix.length === 1 && suffix[0] === "secrets") return tenantSecretsRoute(request, env, db, tenantID)
  if (suffix.join("/") === "owner/password-reset") {
    return ownerPasswordResetRoute(request, env, db, tenantID)
  }
  return notFound()
}

/** Expose only the daily reservation limit. Settings serializes updates with holds. */
async function agentBudgetRoute(request: Request, env: TenancyAdminEnv, db: TenancyDatabase, agent: AgentRef) {
  if (!["GET", "PUT"].includes(request.method)) return methodNotAllowed("GET, PUT")
  if (!await agentBelongsToTenant(db, agent)) return notFound()
  if (!env.SETTINGS) return Response.json({ error: "settings unavailable" }, { status: 503 })
  const settings = env.SETTINGS.getByName(agentSettingsName(agent))
  const update = request.method === "PUT" ? await budgetUpdate(request) : undefined
  if (update instanceof Response) return update
  const response = await settings.fetch(update ? "https://settings/put" : "https://settings/get", update)
  if (!response.ok) return Response.json({ error: "agent budget unavailable" }, { status: 503 })
  const { dailyBudgetUSD, policyBounds } = await response.json<{ dailyBudgetUSD: number; policyBounds?: { dailyBudgetUSD: number } }>()
  if (!Number.isFinite(dailyBudgetUSD)) return Response.json({ error: "invalid agent budget" }, { status: 503 })
  const budget = agentBudgetView(agent, dailyBudgetUSD, policyBounds)
  if (update) logEvent("tenancy.admin.budget", budget)
  return Response.json(budget, { headers: { "cache-control": "no-store" } })
}

/** Separate a tighter owner limit from the operator ceiling without exposing any other policy. */
function agentBudgetView(agent: AgentRef, dailyBudgetUSD: number, bounds?: { dailyBudgetUSD: number }) {
  const operatorDailyBudgetUSD = bounds?.dailyBudgetUSD ?? dailyBudgetUSD
  return { ...agent, dailyBudgetUSD, ...(operatorDailyBudgetUSD !== dailyBudgetUSD && { operatorDailyBudgetUSD }) }
}

async function budgetUpdate(request: Request): Promise<RequestInit | Response> {
  const parsed = await parseObjectJson(request)
  if (!parsed.ok) return badRequest(parsed.error)
  const { dailyBudgetUSD } = parsed.value
  if (Object.keys(parsed.value).length !== 1 || typeof dailyBudgetUSD !== "number" ||
    !Number.isFinite(dailyBudgetUSD) || dailyBudgetUSD < 0 || dailyBudgetUSD > 100_000) {
    return badRequest("Supply only dailyBudgetUSD as a number between 0 and 100000.")
  }
  return { method: "POST", body: JSON.stringify({ dailyBudgetUSD }), headers: { "content-type": "application/json" } }
}

/**
 * POST /api/tenants/:id/secrets - the operator's narrow vault write.
 *
 * Only OPERATOR_WRITABLE_SECRET_KEYS may be written, the tenant's default
 * agent owns the record, and the audit line carries the key name, never the
 * value. Every other key is refused before any storage is touched.
 */
interface OperatorSecretWrite {
  key: string
  value: string
}

/** Validate the one writable key and a bounded value; a Response is the refusal. */
function operatorSecretInput(body: Record<string, unknown>): OperatorSecretWrite | Response {
  const { key, value } = body
  if (typeof key !== "string" || !OPERATOR_WRITABLE_SECRET_KEYS.has(key)) {
    return Response.json({ error: "secret key is not writable by the operator" }, { status: 403 })
  }
  if (typeof value !== "string" || value.length === 0 || value.length > 2048) {
    return badRequest("value must be a non-empty string of at most 2048 characters")
  }
  return { key, value }
}

async function tenantSecretsRoute(
  request: Request,
  env: TenancyAdminEnv,
  db: TenancyDatabase,
  tenantID: string,
): Promise<Response> {
  if (request.method !== "POST") return methodNotAllowed("POST")
  const parsed = await parseObjectJson(request)
  if (!parsed.ok) return badRequest(parsed.error)
  const input = operatorSecretInput(parsed.value)
  if (input instanceof Response) {
    if (input.status === 403) logEvent("tenancy.admin.secret", { action: "refused", tenantID })
    return input
  }
  const tenant = await db.prepare("SELECT id FROM tenants WHERE id = ?1").bind(tenantID).first<{ id: string }>()
  if (!tenant) return notFound()
  const agentID = await defaultAgentID(db, tenantID)
  if (!agentID) return conflict("tenant has no default agent")
  const settings = env.SETTINGS
  if (!settings) return Response.json({ error: "settings storage is not configured" }, { status: 503 })
  const written = await settings.getByName(agentSettingsName({ tenantID, agentID })).fetch(
    "https://settings/secrets/put",
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(input),
    },
  )
  if (!written.ok) return Response.json({ error: "secret write failed" }, { status: 503 })
  // Key name only; the value never reaches a log.
  logEvent("tenancy.admin.secret", { action: "write", tenantID, agentID, key: input.key })
  return Response.json({ ok: true, key: input.key })
}

/**
 * POST /api/tenants/:id/owner/password-reset - the operator backstop.
 *
 * Reuses Better Auth's own reset request (single-use token, expiry, session
 * revocation) with a capturing sender, and returns the token to the bearer
 * holder instead of depending on mail delivery. The token is not logged.
 */
async function ownerPasswordResetRoute(
  request: Request,
  env: TenancyAdminEnv,
  db: TenancyDatabase,
  tenantID: string,
): Promise<Response> {
  if (request.method !== "POST") return methodNotAllowed("POST")
  const tenant = await db
    .prepare("SELECT id, owner_user_id FROM tenants WHERE id = ?1")
    .bind(tenantID)
    .first<{ id: string; owner_user_id: string | null }>()
  if (!tenant) return notFound()
  if (!tenant.owner_user_id) return conflict("tenant has no owner")
  const user = await db
    .prepare('SELECT id, email FROM "user" WHERE id = ?1')
    .bind(tenant.owner_user_id)
    .first<{ id: string; email: string }>()
  if (!user?.email) return notFound()
  if (!env.BETTER_AUTH_SECRET || !env.APP_ORIGIN) {
    return Response.json({ error: "auth is not configured" }, { status: 503 })
  }
  let resetToken: string | undefined
  // createAuth reads tenancy, origin and secret here; the Settings binding is
  // only used by session hooks, which the reset request does not run.
  const auth = createAuth(
    { TENANCY: env.TENANCY, APP_ORIGIN: env.APP_ORIGIN, BETTER_AUTH_SECRET: env.BETTER_AUTH_SECRET } as AuthEnv,
    {
      emailSender: {
        async send(message) {
          const link = message.text?.match(/https?:\/\/\S+/)?.[0]
          if (!link) return
          try {
            resetToken = new URL(link).searchParams.get("token") ?? undefined
          } catch {
            resetToken = undefined
          }
        },
      },
    },
  )
  await auth.api.requestPasswordReset({ body: { email: user.email } })
  logEvent("tenancy.admin.password_reset", { action: "request", tenantID })
  return resetToken ? Response.json({ status: true, resetToken }) : Response.json({ status: true })
}

/** A tenant id that is valid and leaves room for its derived default agent id. */
function tenantIDInput(value: unknown): string | Response {
  if (typeof value !== "string" || !validTenantID(value)) {
    return badRequest("id must match ^[a-z0-9][a-z0-9_-]{0,63}$")
  }
  if (!validDefaultAgentTenantID(value)) {
    return badRequest("id must be at most 56 characters so its default agent id fits")
  }
  return value
}

async function createTenant(request: Request, db: TenancyDatabase): Promise<Response> {
  const parsed = await parseObjectJson(request)
  if (!parsed.ok) return badRequest(parsed.error)
  const id = tenantIDInput(parsed.value.id)
  if (id instanceof Response) return id
  const slackTeamID = slackID(parsed.value.slackTeamID)
  const name = text(parsed.value.name)
  if (!slackTeamID) return badRequest("slackTeamID is required")
  if (!name) return badRequest("name is required")
  const createdAt = Date.now()
  const inserted = await db.prepare("INSERT INTO tenants (id, slack_team_id, name, created_at) VALUES (?1, ?2, ?3, ?4) ON CONFLICT DO NOTHING")
    .bind(id, slackTeamID, name, createdAt).run()
  if (!changedRows(inserted)) {
    const existing = await db.prepare(
      "SELECT id, slack_team_id, name, created_at FROM tenants WHERE id = ?1 AND slack_team_id = ?2 AND name = ?3",
    ).bind(id, slackTeamID, name).first<TenantRow>()
    return existing ? Response.json({ tenant: tenantView(existing), created: false }) : conflict("tenant id or Slack team already exists")
  }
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
  const row: AgentRow = {
    id: input.id, tenant_id: input.tenantID, name: input.name,
    workspace_repo: input.workspaceRepo ?? null, workspace_branch: input.workspaceBranch ?? null,
    model: input.model ?? null, created_at: Date.now(),
  }
  const inserted = await db.prepare(`INSERT INTO agents (id, tenant_id, name, workspace_repo, workspace_branch, model, created_at)
    VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7) ON CONFLICT(id) DO NOTHING`)
    .bind(row.id, row.tenant_id, row.name, row.workspace_repo, row.workspace_branch, row.model, row.created_at).run()
  if (!changedRows(inserted)) {
    const existing = await db.prepare(
      "SELECT id, tenant_id, name, workspace_repo, workspace_branch, model, created_at FROM agents WHERE id = ?1",
    ).bind(input.id).first<AgentRow>()
    return existing && sameAgent(existing, input)
      ? Response.json({ agent: agentView(existing), created: false })
      : conflict("agent id already exists")
  }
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
  ).bind(agentID).first<{ agent_id: string; slack_team_id: string | null }>()
  if (!agent) return notFound()
  if (!agent.slack_team_id) return conflict("tenant has no Slack team")
  const createdAt = Date.now()
  const inserted = await db.prepare(`INSERT INTO channel_bindings (slack_team_id, channel_id, agent_id, created_at)
      SELECT t.slack_team_id, ?2, a.id, ?4 FROM agents a JOIN tenants t ON t.id = a.tenant_id
      WHERE a.id = ?3 AND t.slack_team_id = ?1
      ON CONFLICT(slack_team_id, channel_id) DO NOTHING`)
    .bind(agent.slack_team_id, channelID, agentID, createdAt).run()
  if (!changedRows(inserted)) {
    const existing = await db.prepare(
      "SELECT * FROM channel_bindings WHERE slack_team_id = ?1 AND channel_id = ?2",
    ).bind(agent.slack_team_id, channelID).first<ChannelRow>()
    return existing?.agent_id === agentID
      ? Response.json({ channel: channelView(existing), created: false })
      : conflict("Slack channel binding changed or belongs to another agent")
  }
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
