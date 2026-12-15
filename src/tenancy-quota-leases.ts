/** Read-only lease snapshots for Settings compatibility and operator inspection. */

import type { ActiveScopeCounts, QuotaDatabase, QuotaOptions } from "./tenancy-quota"
import { errorMessage, readAgentPolicyContext, timestamp } from "./tenancy-quota-integration"

export interface AgentLeaseSnapshot {
  cap: number
  active: Array<{ id: string; expiresAt: number }>
  activeCount: ActiveScopeCounts
}

export type AgentLeaseSnapshotResult =
  | { kind: "ok"; snapshot: AgentLeaseSnapshot }
  | { kind: "unavailable"; reason: string }

/** Read one agent's live lease list for compatibility with the Settings route. */
export async function getAgentLeaseSnapshot(
  db: QuotaDatabase,
  input: { tenantID: string; agentID: string },
  options?: QuotaOptions,
): Promise<AgentLeaseSnapshotResult> {
  let now: number
  try { now = timestamp(options) } catch (error) { return { kind: "unavailable", reason: errorMessage(error) } }
  try {
    const resolved = await readAgentPolicyContext(db, input.tenantID, input.agentID, now)
    if (!resolved.ok) {
      return {
        kind: "unavailable",
        reason: resolved.reason === "not_registered" ? "tenant or agent is not registered"
          : resolved.reason === "not_configured" ? "quota policy is not configured" : "quota scope counts are unavailable",
      }
    }
    const { caps, counts } = resolved
    const { results } = await db.prepare(
      `SELECT lease_id, expires_at FROM quota_leases
        WHERE tenant_id = ?1 AND agent_id = ?2 AND expires_at > ?3
        ORDER BY acquired_at, lease_id`,
    ).bind(input.tenantID, input.agentID, now).all<{ lease_id: string; expires_at: number }>()
    return {
      kind: "ok",
      snapshot: {
        cap: caps.agentCap,
        active: results.map(row => ({ id: row.lease_id, expiresAt: row.expires_at })),
        activeCount: { agent: counts.agent_used, tenant: counts.tenant_used, account: counts.account_used },
      },
    }
  } catch (error) {
    return { kind: "unavailable", reason: errorMessage(error) }
  }
}

export interface QuotaLeaseOverview {
  cap: number
  active: Array<{ id: string; tenantID: string; agentID: string; expiresAt: number }>
  account: { maxContainers: number; updatedAt: number } | null
}

export type QuotaLeaseOverviewResult =
  | { kind: "ok"; overview: QuotaLeaseOverview }
  | { kind: "unavailable"; reason: string }

/** Operator view of every active lease across tenants; never a lease grant. */
export async function getQuotaLeaseOverview(
  db: QuotaDatabase,
  options?: QuotaOptions,
): Promise<QuotaLeaseOverviewResult> {
  let now: number
  try { now = timestamp(options) } catch (error) { return { kind: "unavailable", reason: errorMessage(error) } }
  try {
    const [account, { results }] = await Promise.all([
      db.prepare("SELECT max_containers, updated_at FROM account_quota_policies WHERE id = 'account'")
        .bind().first<{ max_containers: number; updated_at: number }>(),
      db.prepare(
        `SELECT lease_id, tenant_id, agent_id, expires_at FROM quota_leases
          WHERE expires_at > ?1 ORDER BY tenant_id, agent_id, acquired_at, lease_id`,
      ).bind(now).all<{ lease_id: string; tenant_id: string; agent_id: string; expires_at: number }>(),
    ])
    return {
      kind: "ok",
      overview: {
        cap: account?.max_containers ?? 0,
        active: results.map(row => ({
          id: row.lease_id, tenantID: row.tenant_id, agentID: row.agent_id, expiresAt: row.expires_at,
        })),
        account: account ? { maxContainers: account.max_containers, updatedAt: account.updated_at } : null,
      },
    }
  } catch (error) {
    return { kind: "unavailable", reason: errorMessage(error) }
  }
}