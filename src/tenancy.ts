/**
 * Tenant → agent → channel identity.
 *
 * Tenancy is deliberately a naming/authorization layer, not a second runtime:
 * a channel binding decides which agent (and therefore which conversation
 * namespace) a Slack event belongs to. The Durable Object already isolates
 * storage by name, so namespacing the conversation key isolates state,
 * checkpoints and account seeds without changing the container model.
 *
 * Deployments with neither D1 nor a mode keep their single-tenant keys.
 * With D1 bound or strict mode configured, resolution is strict: an
 * unknown, invalid or unavailable binding fails closed instead of falling back.
 * Pure decisions run in blood/backend/tenancy.blood.
 */

import { backend } from "./blood/backend"
import { logEvent } from "./log"

export interface AgentRef {
  tenantID: string
  agentID: string
}

/** The bound half of a D1 statement: what the resolver and provisioning need. */
export interface TenancyBoundStatement {
  first<T = unknown>(): Promise<T | null>
  run(): Promise<unknown>
  all<T = unknown>(): Promise<{ results: T[] }>
}

/** The subset of D1 the resolver needs; keeps tests free of Workers globals. */
export interface TenancyStatement {
  bind(...values: unknown[]): TenancyBoundStatement
}

export interface TenancyDatabase {
  prepare(query: string): TenancyStatement
}

/**
 * Rows changed by a D1 run, or 0 when the runtime omits the meta. Callers use
 * it to tell an insert that happened from one a conditional statement skipped.
 */
export function changedRows(result: unknown): number {
  return backend.changedRows(result)
}

export const LEGACY_ACCOUNT_STATE_KEY = backend.legacyAccountStateKey() as "account/state.tar.gz"

/** Tenant/agent ids are used in DO names and R2 keys; keep them boring. */
export function validTenantID(value: string | undefined): value is string {
  return backend.validTenantId(value)
}

export function validAgentRef(agent: AgentRef | undefined): agent is AgentRef {
  return backend.validAgentRef(agent)
}

/** Check the current agent owner before opening a scoped Settings or conversation handle. */
export async function agentBelongsToTenant(db: TenancyDatabase, agent: AgentRef): Promise<boolean> {
  if (!validAgentRef(agent)) return false
  const row = await db.prepare(
    "SELECT a.id FROM agents a JOIN tenants t ON t.id = a.tenant_id WHERE t.id = ?1 AND a.id = ?2",
  ).bind(agent.tenantID, agent.agentID).first()
  return Boolean(row)
}

/** Prefix that identifies every conversation belonging to one agent. */
export function agentKeyPrefix(agent: AgentRef): string {
  return backend.agentKeyPrefix(agent)
}

/** Namespace a legacy conversation key (`channel:thread`) under an agent. */
export function conversationKey(agent: AgentRef, legacyKey: string): string {
  const result = backend.conversationKey(agent, legacyKey)
  if (!result.ok) throw new Error(result.error)
  return result.key
}

/** Recover the agent from a namespaced conversation key, if there is one. */
export function parseConversationKey(key: string | undefined): AgentRef | undefined {
  const agent = backend.parseConversationKey(key)
  return agent === null ? undefined : agent
}

/**
 * Account seed (provider credentials) for an agent.
 *
 * A namespaced conversation never falls back to the legacy global seed: that
 * would let a newly bound agent inherit another tenant's credentials.
 */
export function accountStateKey(agent: AgentRef | undefined): string {
  return backend.tenantAccountStateKey(agent)
}

/** The subset of the Worker environment the resolver needs. */
export interface TenancyEnv {
  TENANCY?: TenancyDatabase
  /** Explicit migration switch: "legacy" keeps unbound channels on legacy keys. */
  TENANCY_MODE?: string
}

export type TenancyMode = "legacy" | "strict"

/**
 * Presence of D1 means strict tenancy. The explicit "legacy" value is the
 * bounded backfill window: an operator setting, never an error fallback, and it
 * only affects channels with no binding. A D1 failure still fails closed.
 */
export function tenancyMode(env: TenancyEnv): TenancyMode {
  return backend.tenancyMode(Boolean(env.TENANCY), env.TENANCY_MODE)
}

/** Explicit outcome of resolving one Slack channel; callers must handle each. */
export type TenancyResolution =
  | { state: "legacy" }
  | { state: "resolved"; agent: AgentRef }
  | { state: "unbound" }
  | { state: "invalid"; reason: string }
  | { state: "unavailable"; cause?: unknown }

/**
 * Resolve a Slack channel to its agent without hiding failures. Unlike the
 * compatibility projection below, an unknown channel is `unbound`, never
 * `undefined` that a caller could mistake for "tenancy off".
 */
export async function resolveChannelAgent(
  env: TenancyEnv,
  teamId: string | undefined,
  channelId: string | undefined,
): Promise<TenancyResolution> {
  if (!env.TENANCY) {
    const resolution = backend.resolveChannelAgentDecision({
      tenancyPresent: false, tenancyMode: env.TENANCY_MODE, teamId, channelId, row: null,
    })
    if (resolution.state === "unavailable") return { state: "unavailable", cause: new Error(resolution.reason) }
    return { state: "legacy" }
  }
  if (!teamId || !channelId) return { state: "unbound" }
  let row: { agent_id: string | null; tenant_id: string | null } | null
  try {
    row = await env.TENANCY.prepare(
      `SELECT b.agent_id AS agent_id, t.id AS tenant_id
         FROM channel_bindings b
         LEFT JOIN agents a ON a.id = b.agent_id
         LEFT JOIN tenants t ON t.id = a.tenant_id AND t.slack_team_id = b.slack_team_id
        WHERE b.slack_team_id = ?1 AND b.channel_id = ?2`,
    )
      .bind(teamId, channelId)
      .first<{ agent_id: string | null; tenant_id: string | null }>()
  } catch (cause) {
    return { state: "unavailable", cause }
  }
  const resolution = backend.resolveChannelAgentDecision({
    tenancyPresent: true, tenancyMode: env.TENANCY_MODE, teamId, channelId, row,
  })
  if (resolution.state === "resolved" && resolution.agent !== null) {
    return { state: "resolved", agent: resolution.agent }
  }
  if (resolution.state === "invalid") return { state: "invalid", reason: resolution.reason }
  return { state: "unbound" }
}

/**
 * Compatibility projection for callers that still expect `AgentRef | undefined`
 * (B2/B4 move them to the explicit states). It preserves the old contract:
 * unknown or invalid is undefined, and a D1 failure is rethrown.
 */
export async function resolveAgentForChannel(
  env: TenancyEnv,
  teamId: string | undefined,
  channelId: string | undefined,
): Promise<AgentRef | undefined> {
  const resolution = await resolveChannelAgent(env, teamId, channelId)
  if (resolution.state === "resolved") return resolution.agent
  if (resolution.state === "unavailable") {
    throw resolution.cause instanceof Error ? resolution.cause : new Error("tenancy database unavailable")
  }
  return undefined
}

/** The registry the alert fan-out reads; D1 is absent in legacy mode. */
export interface AgentRegistryEnv {
  TENANCY?: TenancyDatabase
}

/** Validated agents plus the rows that could not be used. */
export interface AgentSelection {
  agents: AgentRef[]
  /** Rows dropped because they cannot address a Settings DO. */
  rejected: number
}

/**
 * Validate and deduplicate agent refs, keeping first-seen order. Invalid refs
 * are counted in `rejected`, never dropped silently.
 */
export function selectAgents(agents: Iterable<AgentRef>): AgentSelection {
  return backend.selectAgents(Array.from(agents))
}

/**
 * Every agent registered in D1, validated and deduplicated, with the
 * malformed rows counted. A D1 failure is thrown, never flattened to an empty
 * list: "no agents" would silently turn the alert fan-out off.
 */
export async function enumerateAgents(env: TenancyEnv): Promise<AgentSelection> {
  if (!env.TENANCY) {
    const decision = backend.agentRegistryDecision({
      tenancyPresent: false, tenancyMode: env.TENANCY_MODE, agents: [],
    })
    if (!decision.ok) throw new Error(decision.error)
    return { agents: decision.agents, rejected: decision.rejected }
  }
  const { results } = await env.TENANCY.prepare(
    "SELECT id, tenant_id FROM agents ORDER BY created_at, id",
  ).bind().all<{ id: string; tenant_id: string }>()
  return selectAgents(results.map(row => ({ tenantID: row.tenant_id, agentID: row.id })))
}

/**
 * The validated, deduplicated agent list. Malformed rows are logged with their
 * count before being left out; {@link enumerateAgents} returns the count.
 */
export async function listAgents(env: TenancyEnv): Promise<AgentRef[]> {
  const { agents, rejected } = await enumerateAgents(env)
  if (rejected > 0) logEvent("tenancy.agents.rejected", { rejected })
  return agents
}

// ── Tenant roles ──────────────────────────────────────────────────

/**
 * Roles a tenant actor can hold. Ownership is the only role modelled today:
 * tenants.owner_user_id is the membership record, so there is no members
 * table to join.
 */
export type TenantRole = "owner"

/** Higher outranks lower; requireTenantRole compares against this. */
export const TENANT_ROLE_RANK: Readonly<Record<TenantRole, number>> = { owner: backend.tenantRoleOwnerRank() }

/**
 * Who is asking for a tenant-scoped action. A bearer token is the deployment
 * operator (already authorized by authorizeApiToken); a browser session is one
 * CHS user.
 */
export type TenantActor =
  | { kind: "bearer" }
  | { kind: "session"; userID: string }

/**
 * Middleware for tenant-scoped routes: undefined when the actor may act on the
 * tenant at the required role, otherwise the response to send.
 *
 * A session is allowed only when it owns the tenant. The same 403 answers "no
 * such tenant" and "someone else's tenant" so the response is not an existence
 * oracle; only an authenticated operator (bearer) gets a 404, because that
 * caller already administers every tenant.
 */
export async function requireTenantRole(
  env: Pick<TenancyEnv, "TENANCY">,
  actor: TenantActor,
  tenantID: string,
  requiredRole: TenantRole = "owner",
): Promise<Response | undefined> {
  const answer = (decision: { allowed: boolean; status: number; error: string }) =>
    decision.allowed ? undefined : Response.json({ error: decision.error }, { status: decision.status })
  if (!validTenantID(tenantID)) {
    return answer(backend.requireTenantRoleDecision({
      tenantID, tenancyPresent: Boolean(env.TENANCY), dbUnavailable: false, row: null, actor, requiredRole,
    }))
  }
  if (!env.TENANCY) {
    return answer(backend.requireTenantRoleDecision({
      tenantID, tenancyPresent: false, dbUnavailable: false, row: null, actor, requiredRole,
    }))
  }
  let row: { id: string; owner_user_id: string | null } | null
  try {
    row = await env.TENANCY.prepare("SELECT id, owner_user_id FROM tenants WHERE id = ?1")
      .bind(tenantID)
      .first<{ id: string; owner_user_id: string | null }>()
  } catch {
    return answer(backend.requireTenantRoleDecision({
      tenantID, tenancyPresent: true, dbUnavailable: true, row: null, actor, requiredRole,
    }))
  }
  return answer(backend.requireTenantRoleDecision({
    tenantID, tenancyPresent: true, dbUnavailable: false, row, actor, requiredRole,
  }))
}
