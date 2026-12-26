import {
  adminLayout, adminStep as step, type AdminError, type AgentInput, type AgentRow, type ChannelRow, type TenantRow,
} from "./blood/api-tenancy-admin"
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

const badRequest = (error: string) => Response.json({ error }, { status: 400 })
function refusal(code: AdminError) {
  const [status, error] = adminLayout().errors[code]
  return Response.json({ error }, { status })
}
const methodNotAllowed = (allow: string) =>
  new Response("method not allowed", { status: 405, headers: { allow } })

function length(value: unknown) {
  return typeof value === "string" ? value.length : -1
}

function validID(value: unknown) {
  return typeof value === "string" && validTenantID(value)
}

function view<Row>(fields: [keyof Row, string, boolean?][], row: Row) {
  const result: Record<string, unknown> = {}
  for (const [column, field, optional] of fields) {
    const value = row[column]
    if (!optional || value) result[field] = value
  }
  return result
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
  const section = step("scope", parts.slice(0, 2).join("/"))
  if (!section) return undefined
  const denied = authorizeApiToken(request, env)
  if (denied) return denied
  const db = env.TENANCY
  if (!db) return refusal("database")
  try {
    return section === "tenants"
      ? await tenantsRoute(request, env, db, parts)
      : await agentsRoute(request, db, url, parts)
  } catch {
    logEvent("tenancy.admin.failed", { route: parts.slice(1, 3).join("/") })
    return refusal("failed")
  }
}

function decodedID(raw: string | undefined) {
  return safeDecode(raw ?? "") ?? ""
}

async function tenantsRoute(
  request: Request,
  env: TenancyAdminEnv,
  db: TenancyDatabase,
  parts: string[],
): Promise<Response> {
  const route = step("tenants", parts.length === 6 ? parts.slice(2).join("/") : "", parts.length)
  if (route === "collection") return tenantsCollectionRoute(request, db)
  if (route === "grant") return adminGrantRoute(request, env.SETTINGS)
  const tenantID = decodedID(parts[2])
  const target = step("tenant", parts[3], parts.length, validTenantID(tenantID))
  switch (target) {
    case "workspace": return bootstrapRoute(request, env.SETTINGS, tenantID, parts.slice(4).join("/"))
    case "secret": return tenantSecretsRoute(request, env, db, tenantID)
    case "owner": return step("owner", parts[4]) === "reset"
      ? ownerPasswordResetRoute(request, env, db, tenantID) : refusal("missing")
    case "agent": return tenantAgentRoute(request, env, db, { tenantID, parts })
    default: return refusal(target)
  }
}

async function tenantAgentRoute(
  request: Request, env: TenancyAdminEnv, db: TenancyDatabase, { tenantID, parts }: { tenantID: string; parts: string[] },
) {
  const agentID = decodedID(parts[4])
  const target = step("agent", parts[5], 0, validTenantID(agentID))
  if (target === "internet") return operatorInternetRoute(request, env, db, { tenantID, agentID })
  if (target === "budget") return agentBudgetRoute(request, env, db, { tenantID, agentID })
  return refusal(target)
}

async function tenantsCollectionRoute(request: Request, db: TenancyDatabase): Promise<Response> {
  const action = step("collection", request.method)
  if (action === "create") return createTenant(request, db)
  if (action !== "list") return methodNotAllowed(action)
  const { results } = await db.prepare(
    "SELECT id, slack_team_id, name, created_at FROM tenants ORDER BY created_at, id",
  ).bind().all<TenantRow>()
  return Response.json({ tenants: results.map(row => view(adminLayout().tenant, row)) })
}

/** Expose only the daily reservation limit. Settings serializes updates with holds. */
async function agentBudgetRoute(request: Request, env: TenancyAdminEnv, db: TenancyDatabase, agent: AgentRef) {
  const action = step("budget", request.method)
  if (action === "GET, PUT") return methodNotAllowed(action)
  if (!await agentBelongsToTenant(db, agent)) return refusal("missing")
  if (!env.SETTINGS) return refusal("settings")
  const settings = env.SETTINGS.getByName(agentSettingsName(agent))
  const update = action === "update" ? await budgetUpdate(request) : undefined
  if (update instanceof Response) return update
  const response = await settings.fetch(update ? "https://settings/put" : "https://settings/get", update)
  if (!response.ok) return refusal("budgetUnavailable")
  const { dailyBudgetUSD, policyBounds } = await response.json<{ dailyBudgetUSD: number; policyBounds?: { dailyBudgetUSD: number } }>()
  if (!Number.isFinite(dailyBudgetUSD)) return refusal("invalidBudget")
  const budget = agentBudgetView(agent, dailyBudgetUSD, policyBounds)
  if (update) logEvent("tenancy.admin.budget", budget)
  return Response.json(budget, { headers: { "cache-control": "no-store" } })
}

/** Separate a tighter owner limit from the operator ceiling without exposing any other policy. */
function agentBudgetView(agent: AgentRef, dailyBudgetUSD: number, bounds?: { dailyBudgetUSD: number }) {
  const operatorDailyBudgetUSD = bounds?.dailyBudgetUSD ?? dailyBudgetUSD
  const field = step("ceiling", "", 0, operatorDailyBudgetUSD === dailyBudgetUSD)
  return { ...agent, dailyBudgetUSD, ...(field && { [field]: operatorDailyBudgetUSD }) }
}

async function budgetUpdate(request: Request): Promise<RequestInit | Response> {
  const parsed = await parseObjectJson(request)
  if (!parsed.ok) return badRequest(parsed.error)
  const { dailyBudgetUSD } = parsed.value
  const error = step("limit", "", typeof dailyBudgetUSD === "number" ? dailyBudgetUSD : NaN,
    Object.keys(parsed.value).length === 1)
  if (error) return refusal(error)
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
  const error = step("credential", "", length(value), typeof key === "string" && OPERATOR_WRITABLE_SECRET_KEYS.has(key))
  if (error) return refusal(error)
  return { key: key as string, value: value as string }
}

async function tenantSecretsRoute(
  request: Request,
  env: TenancyAdminEnv,
  db: TenancyDatabase,
  tenantID: string,
): Promise<Response> {
  const action = step("secret", request.method)
  if (action !== "write") return methodNotAllowed(action)
  const parsed = await parseObjectJson(request)
  if (!parsed.ok) return badRequest(parsed.error)
  const input = operatorSecretInput(parsed.value)
  if (input instanceof Response) {
    if (input.status === 403) logEvent("tenancy.admin.secret", { action: "refused", tenantID })
    return input
  }
  const tenant = await db.prepare("SELECT id FROM tenants WHERE id = ?1").bind(tenantID).first<{ id: string }>()
  if (!tenant) return refusal("missing")
  const agentID = await defaultAgentID(db, tenantID)
  if (!agentID) return refusal("defaultAgent")
  const settings = env.SETTINGS
  if (!settings) return refusal("storage")
  const written = await settings.getByName(agentSettingsName({ tenantID, agentID })).fetch(
    "https://settings/secrets/put",
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(input),
    },
  )
  if (!written.ok) return refusal("writeFailed")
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
  const action = step("reset", request.method)
  if (action !== "write") return methodNotAllowed(action)
  const tenant = await db
    .prepare("SELECT id, owner_user_id FROM tenants WHERE id = ?1")
    .bind(tenantID)
    .first<{ id: string; owner_user_id: string | null }>()
  if (!tenant) return refusal("missing")
  if (!tenant.owner_user_id) return refusal("owner")
  const user = await db
    .prepare('SELECT id, email FROM "user" WHERE id = ?1')
    .bind(tenant.owner_user_id)
    .first<{ id: string; email: string }>()
  if (!user?.email) return refusal("missing")
  if (!env.BETTER_AUTH_SECRET || !env.APP_ORIGIN) {
    return refusal("auth")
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

async function createTenant(request: Request, db: TenancyDatabase): Promise<Response> {
  const parsed = await parseObjectJson(request)
  if (!parsed.ok) return badRequest(parsed.error)
  const { id, slackTeamID, name } = parsed.value
  const error = step("id", "", 0, validID(id)) ||
    step("default", "", 0, validDefaultAgentTenantID(id as string)) ||
    step("team", "", 0, validID(slackTeamID)) || step("name", "", length(name))
  if (error) return refusal(error)
  const createdAt = Date.now()
  const inserted = await db.prepare("INSERT INTO tenants (id, slack_team_id, name, created_at) VALUES (?1, ?2, ?3, ?4) ON CONFLICT DO NOTHING")
    .bind(id, slackTeamID, name, createdAt).run()
  if (!changedRows(inserted)) {
    const existing = await db.prepare(
      "SELECT id, slack_team_id, name, created_at FROM tenants WHERE id = ?1 AND slack_team_id = ?2 AND name = ?3",
    ).bind(id, slackTeamID, name).first<TenantRow>()
    return existing ? Response.json({ tenant: view(adminLayout().tenant, existing), created: false }) : refusal("tenantConflict")
  }
  logEvent("tenancy.admin.tenant", { action: "create", tenantID: id as string })
  const tenant = view(adminLayout().tenant, { id, slack_team_id: slackTeamID, name, created_at: createdAt } as TenantRow)
  return Response.json({ tenant, created: true }, { status: 201 })
}

async function agentsRoute(request: Request, db: TenancyDatabase, url: URL, parts: string[]): Promise<Response> {
  if (step("agents", "", parts.length) === "collection") {
    const action = step("collection", request.method)
    if (action === "list") return listAgents(db, url)
    if (action === "create") return createAgent(request, db)
    return methodNotAllowed(action)
  }
  const agentID = decodedID(parts[2])
  if (step("channel", parts[3], parts.length, !!agentID) === "missing") return refusal("missing")
  const action = step("channels", request.method)
  if (action === "GET, PUT, DELETE") return methodNotAllowed(action)
  if (!validTenantID(agentID)) return refusal("invalidAgent")
  if (action === "list") return listChannels(db, agentID)
  if (action === "bind") return bindChannel(request, db, agentID)
  return unbindChannel(db, url, agentID)
}

async function listAgents(db: TenancyDatabase, url: URL): Promise<Response> {
  const tenantID = url.searchParams.get("tenantID")
  const error = step("filter", "", 0, tenantID === null || validTenantID(tenantID))
  if (error) return refusal(error)
  const columns = "id, tenant_id, name, workspace_repo, workspace_branch, model, created_at"
  const statement = tenantID
    ? db.prepare(`SELECT ${columns} FROM agents WHERE tenant_id = ?1 ORDER BY created_at, id`).bind(tenantID)
    : db.prepare(`SELECT ${columns} FROM agents ORDER BY created_at, id`).bind()
  const { results } = await statement.all<AgentRow>()
  return Response.json({ agents: results.map(row => view(adminLayout().agent, row)) })
}

function agentInput(value: Record<string, unknown>): AgentInput | Response {
  const { id, tenantID, name, workspaceRepo, workspaceBranch, model } = value
  const error = step("id", "", 0, validID(id)) || step("tenantID", "", 0, validID(tenantID)) ||
    step("name", "", length(name))
  if (error) return refusal(error)
  for (const field of ["workspaceRepo", "workspaceBranch", "model"]) {
    if (value[field] === undefined) continue
    const invalid = step("optional", field, length(value[field]))
    if (invalid) return refusal(invalid)
  }
  return { id, tenantID, name, workspaceRepo, workspaceBranch, model } as AgentInput
}

function sameAgent(row: AgentRow, input: AgentInput): boolean {
  return adminLayout().replay.every(([column, field]) =>
    (row[column] ?? undefined) === input[field])
}

async function createAgent(request: Request, db: TenancyDatabase): Promise<Response> {
  const parsed = await parseObjectJson(request)
  if (!parsed.ok) return badRequest(parsed.error)
  const input = agentInput(parsed.value)
  if (input instanceof Response) return input
  const tenant = await db.prepare("SELECT id FROM tenants WHERE id = ?1").bind(input.tenantID).first<{ id: string }>()
  if (!tenant) return refusal("noTenant")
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
      ? Response.json({ agent: view(adminLayout().agent, existing), created: false })
      : refusal("agentConflict")
  }
  logEvent("tenancy.admin.agent", { action: "create", agentID: input.id })
  return Response.json({ agent: view(adminLayout().agent, row), created: true }, { status: 201 })
}

async function listChannels(db: TenancyDatabase, agentID: string): Promise<Response> {
  const agent = await db.prepare("SELECT id FROM agents WHERE id = ?1").bind(agentID).first<{ id: string }>()
  if (!agent) return refusal("missing")
  const { results } = await db.prepare(
    "SELECT slack_team_id, channel_id, agent_id, created_at FROM channel_bindings WHERE agent_id = ?1 ORDER BY created_at, channel_id",
  ).bind(agentID).all<ChannelRow>()
  return Response.json({ channels: results.map(row => view(adminLayout().channel, row)) })
}

async function bindChannel(request: Request, db: TenancyDatabase, agentID: string): Promise<Response> {
  const parsed = await parseObjectJson(request)
  if (!parsed.ok) return badRequest(parsed.error)
  const channelID = parsed.value.channelID
  const error = step("binding", "", 0, validID(channelID))
  if (error) return refusal(error)
  const agent = await db.prepare(
    `SELECT a.id AS agent_id, t.slack_team_id AS slack_team_id
       FROM agents a JOIN tenants t ON t.id = a.tenant_id WHERE a.id = ?1`,
  ).bind(agentID).first<{ agent_id: string; slack_team_id: string | null }>()
  if (!agent) return refusal("missing")
  if (!agent.slack_team_id) return refusal("noTeam")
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
      ? Response.json({ channel: view(adminLayout().channel, existing), created: false })
      : refusal("channelConflict")
  }
  logEvent("tenancy.admin.channel", { action: "bind", agentID })
  const channel = view(adminLayout().channel, {
    slack_team_id: agent.slack_team_id, channel_id: channelID as string, agent_id: agentID, created_at: createdAt,
  })
  return Response.json({ channel, created: true }, { status: 201 })
}

async function unbindChannel(db: TenancyDatabase, url: URL, agentID: string): Promise<Response> {
  const channelID = url.searchParams.get("channelID")
  const error = step("binding", "", 0, validID(channelID))
  if (error) return refusal(error)
  await db.prepare("DELETE FROM channel_bindings WHERE agent_id = ?1 AND channel_id = ?2").bind(agentID, channelID).run()
  return new Response(null, { status: 204 })
}
