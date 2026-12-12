import type { Env } from "./env"
import type { AgentRef } from "./tenancy"
import { sha256Hex } from "./control-auth"

/** Stable across renames, invalid when any owner, tenant or agent is replaced. */
export async function ownerIdentity(env: Pick<Env, "TENANCY">, agent: AgentRef) {
  if (!env.TENANCY) throw new Error("Workspace authority unavailable")
  const row = await env.TENANCY.prepare(`SELECT u.id AS userID, u.created_at AS userCreated,
      t.created_at AS tenantCreated, a.created_at AS agentCreated
    FROM agents a JOIN tenants t ON a.tenant_id=t.id JOIN "user" u ON t.owner_user_id=u.id
    WHERE t.id=?1 AND a.id=?2 AND u.email_verified=1`)
    .bind(agent.tenantID, agent.agentID).first<{ userID: string; userCreated: number; tenantCreated: number; agentCreated: number }>()
  if (!row?.userID || ![row.userCreated, row.tenantCreated, row.agentCreated].every(Number.isSafeInteger)) return
  const hash = await sha256Hex(JSON.stringify([agent.tenantID, agent.agentID, row.userID, row.userCreated, row.tenantCreated, row.agentCreated]))
  return { userID: row.userID, hash }
}
