import type { AgentRef } from "../../../src/tenancy"

const TENANT_PREFIX = "tenant:"
const AGENT_SEGMENT = ":agent:"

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
