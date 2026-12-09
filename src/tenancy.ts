/**
 * Tenant → agent → channel identity.
 *
 * Tenancy is deliberately a naming/authorization layer, not a second runtime:
 * a channel binding decides which agent (and therefore which conversation
 * namespace) a Slack event belongs to. The Durable Object already isolates
 * storage by name, so namespacing the conversation key isolates state,
 * checkpoints and account seeds without changing the container model.
 *
 * Without `TENANCY` bound, keys stay in the legacy single-tenant form and the
 * caller logs that mode explicitly. With it bound, resolution is strict: an
 * unknown, invalid or unavailable binding fails closed instead of falling back.
 */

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

const TENANT_PREFIX = "tenant:"
const AGENT_SEGMENT = ":agent:"
export const LEGACY_ACCOUNT_STATE_KEY = "account/state.tar.gz"

/** Tenant/agent ids are used in DO names and R2 keys; keep them boring. */
export function validTenantID(value: string | undefined): value is string {
  return typeof value === "string" && /^[a-z0-9][a-z0-9_-]{0,63}$/i.test(value)
}

export function validAgentRef(agent: AgentRef | undefined): agent is AgentRef {
  return Boolean(agent && validTenantID(agent.tenantID) && validTenantID(agent.agentID))
}

/** Prefix that identifies every conversation belonging to one agent. */
export function agentKeyPrefix(agent: AgentRef): string {
  return `${TENANT_PREFIX}${agent.tenantID}${AGENT_SEGMENT}${agent.agentID}:`
}

/** Namespace a legacy conversation key (`channel:thread`) under an agent. */
export function conversationKey(agent: AgentRef, legacyKey: string): string {
  if (!validAgentRef(agent)) throw new Error("invalid tenant/agent id")
  return `${agentKeyPrefix(agent)}${legacyKey}`
}

/** Recover the agent from a namespaced conversation key, if there is one. */
export function parseConversationKey(key: string | undefined): AgentRef | undefined {
  if (!key?.startsWith(TENANT_PREFIX)) return undefined
  const rest = key.slice(TENANT_PREFIX.length)
  const marker = rest.indexOf(AGENT_SEGMENT)
  if (marker <= 0) return undefined
  const tenantID = rest.slice(0, marker)
  const after = rest.slice(marker + AGENT_SEGMENT.length)
  const end = after.indexOf(":")
  if (end <= 0) return undefined
  const agent: AgentRef = { tenantID, agentID: after.slice(0, end) }
  return validAgentRef(agent) ? agent : undefined
}

/**
 * Account seed (provider credentials) for an agent.
 *
 * A namespaced conversation never falls back to the legacy global seed: that
 * would let a newly bound agent inherit another tenant's credentials.
 */
export function accountStateKey(agent: AgentRef | undefined): string {
  return agent && validAgentRef(agent)
    ? `tenants/${agent.tenantID}/agents/${agent.agentID}/account/state.tar.gz`
    : LEGACY_ACCOUNT_STATE_KEY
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
export function tenancyMode(env: Pick<TenancyEnv, "TENANCY" | "TENANCY_MODE">): TenancyMode {
  if (!env.TENANCY) return "legacy"
  return env.TENANCY_MODE === "legacy" ? "legacy" : "strict"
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
  env: Pick<TenancyEnv, "TENANCY">,
  teamId: string | undefined,
  channelId: string | undefined,
): Promise<TenancyResolution> {
  if (!env.TENANCY) return { state: "legacy" }
  if (!teamId || !channelId) return { state: "unbound" }
  try {
    const row = await env.TENANCY.prepare(
      `SELECT b.agent_id AS agent_id, a.tenant_id AS tenant_id
         FROM channel_bindings b
         LEFT JOIN agents a ON a.id = b.agent_id
        WHERE b.slack_team_id = ?1 AND b.channel_id = ?2`,
    )
      .bind(teamId, channelId)
      .first<{ agent_id: string | null; tenant_id: string | null }>()
    if (!row) return { state: "unbound" }
    if (!row.agent_id || !row.tenant_id) {
      return { state: "invalid", reason: "binding references a missing agent or tenant" }
    }
    const agent: AgentRef = { tenantID: row.tenant_id, agentID: row.agent_id }
    return validAgentRef(agent)
      ? { state: "resolved", agent }
      : { state: "invalid", reason: "unsafe tenant or agent id" }
  } catch (cause) {
    return { state: "unavailable", cause }
  }
}

/**
 * Compatibility projection for callers that still expect `AgentRef | undefined`
 * (B2/B4 move them to the explicit states). It preserves the old contract:
 * unknown or invalid is undefined, and a D1 failure is rethrown.
 */
export async function resolveAgentForChannel(
  env: Pick<TenancyEnv, "TENANCY">,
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

/** Deduplication identity: tenant and agent ids cannot contain `:`. */
function agentIdentity(agent: AgentRef): string {
  return `${agent.tenantID}:${agent.agentID}`
}

/**
 * Validate and deduplicate agent refs, keeping first-seen order. Invalid refs
 * are counted in `rejected`, never dropped silently.
 */
export function selectAgents(agents: Iterable<AgentRef>): AgentSelection {
  const seen = new Set<string>()
  const selected: AgentRef[] = []
  let rejected = 0
  for (const agent of agents) {
    if (!validAgentRef(agent)) {
      rejected++
      continue
    }
    const identity = agentIdentity(agent)
    if (seen.has(identity)) continue
    seen.add(identity)
    selected.push({ tenantID: agent.tenantID, agentID: agent.agentID })
  }
  return { agents: selected, rejected }
}

/**
 * Every agent registered in D1, validated and deduplicated, with the
 * malformed rows counted. A D1 failure is thrown, never flattened to an empty
 * list: "no agents" would silently turn the alert fan-out off. No binding
 * means legacy mode, where the registry does not exist yet.
 */
export async function enumerateAgents(env: Pick<TenancyEnv, "TENANCY">): Promise<AgentSelection> {
  if (!env.TENANCY) return { agents: [], rejected: 0 }
  const { results } = await env.TENANCY.prepare(
    "SELECT id, tenant_id FROM agents ORDER BY created_at, id",
  ).bind().all<{ id: string; tenant_id: string }>()
  return selectAgents(results.map(row => ({ tenantID: row.tenant_id, agentID: row.id })))
}

/**
 * The validated, deduplicated agent list. Malformed rows are logged with their
 * count before being left out; {@link enumerateAgents} returns the count.
 */
export async function listAgents(env: Pick<TenancyEnv, "TENANCY">): Promise<AgentRef[]> {
  const { agents, rejected } = await enumerateAgents(env)
  if (rejected > 0) logEvent("tenancy.agents.rejected", { rejected })
  return agents
}
