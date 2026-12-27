/**
 * Tenant → agent → channel identity.
 *
 * Tenancy is deliberately a naming/authorization layer, not a second runtime:
 * a channel binding decides which agent (and therefore which conversation
 * namespace) a Slack event belongs to. The Durable Object already isolates
 * storage by name, so namespacing the conversation key isolates state,
 * checkpoints and account seeds without changing the container model.
 *
 * Channel resolution requires D1 and fails closed when it is unavailable.
 * Pure decisions run in blood/backend/tenancy.blood.
 */

import { turnsBackend as backend } from "./blood/api-turns"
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

/** Account seed for the default agent, including the pre-tenant onboarding conversation. */
/** Historical archive identifier. Active routing always uses agent-scoped keys. */
export const LEGACY_ACCOUNT_STATE_KEY = backend.legacyAccountStateKey() as "account/state.tar.gz"

export const DEFAULT_ACCOUNT_STATE_KEY = "tenants/default/agents/default/account/state.tar.gz"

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

/** Account seed (provider credentials) for an agent; never a global seed. */
export function accountStateKey(agent: AgentRef): string {
  if (!validAgentRef(agent)) throw new Error("invalid tenant/agent id")
  return backend.tenantAccountStateKey(agent)
}

export interface TenancyEnv {
  TENANCY?: TenancyDatabase
  /** Only for interpreting historical configuration with tenancyMode(). */
  TENANCY_MODE?: string
}

export type TenancyMode = "legacy" | "strict"

/** Historical configuration query. Resolution and dispatch always enforce strict tenancy. */
export function tenancyMode(env: TenancyEnv): TenancyMode {
  return backend.tenancyMode(Boolean(env.TENANCY), env.TENANCY_MODE)
}

/** Explicit outcome of resolving one Slack channel; callers must handle each. */
export type TenancyResolution =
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
  if (!env.TENANCY) return { state: "unavailable", cause: new Error("TENANCY binding is missing") }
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
    tenancyPresent: true, tenancyMode: "strict", teamId, channelId, row,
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

/** The registry the alert fan-out reads. */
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
  if (!env.TENANCY) throw new Error("TENANCY binding is missing")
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
  | { kind: "operator" }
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
  // The Blood role policy calls the authenticated deployment operator "bearer".
  const principal = actor.kind === "operator" ? { kind: "bearer" } : { kind: "session", userID: actor.userID }
  const answer = (decision: { allowed: boolean; status: number; error: string }) =>
    decision.allowed ? undefined : Response.json({ error: decision.error }, { status: decision.status })
  if (!validTenantID(tenantID)) {
    return answer(backend.requireTenantRoleDecision({
      tenantID, tenancyPresent: Boolean(env.TENANCY), dbUnavailable: false, row: null, actor: principal, requiredRole,
    }))
  }
  if (!env.TENANCY) {
    return answer(backend.requireTenantRoleDecision({
      tenantID, tenancyPresent: false, dbUnavailable: false, row: null, actor: principal, requiredRole,
    }))
  }
  let row: { id: string; owner_user_id: string | null } | null
  try {
    row = await env.TENANCY.prepare("SELECT id, owner_user_id FROM tenants WHERE id = ?1")
      .bind(tenantID)
      .first<{ id: string; owner_user_id: string | null }>()
  } catch {
    return answer(backend.requireTenantRoleDecision({
      tenantID, tenancyPresent: true, dbUnavailable: true, row: null, actor: principal, requiredRole,
    }))
  }
  return answer(backend.requireTenantRoleDecision({
    tenantID, tenancyPresent: true, dbUnavailable: false, row, actor: principal, requiredRole,
  }))
}
