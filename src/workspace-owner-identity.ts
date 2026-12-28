import { workspaceTeamStoreBackend as backend } from "./blood/api-workspace-team-store"
import type { Env } from "./env"
import type { AgentRef } from "./tenancy"
import { hashOpaqueToken } from "@chester-hill-solutions/auth"

function requireAuthority(binding: Env["TENANCY"]): asserts binding is NonNullable<Env["TENANCY"]> {
  const error = backend.workspaceOwnerError(Boolean(binding))
  if (error) throw new Error(error)
}

/** Stable across renames, invalid when any owner, tenant or agent is replaced. */
export async function ownerIdentity(env: Pick<Env, "TENANCY">, agent: AgentRef) {
  requireAuthority(env.TENANCY)
  const row = await env.TENANCY.prepare(`SELECT u.id AS userID, u.created_at AS userCreated,
      t.created_at AS tenantCreated, a.created_at AS agentCreated
    FROM agents a JOIN tenants t ON a.tenant_id=t.id JOIN "user" u ON t.owner_user_id=u.id
    WHERE t.id=?1 AND a.id=?2 AND u.email_verified=1`)
    .bind(agent.tenantID, agent.agentID).first<{ userID: string; userCreated: number; tenantCreated: number; agentCreated: number }>()
  const fields = backend.workspaceOwnerFields(row)
  if (!fields || !row) return
  const hash = hashOpaqueToken(JSON.stringify(fields.map(key =>
    key === "tenantID" || key === "agentID" ? agent[key] : row[key],
  )))
  return { userID: row.userID, hash }
}
