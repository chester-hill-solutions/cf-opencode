/**
 * Tenant provisioning for browser accounts.
 *
 * One CHS user owns one tenant (tenants.owner_user_id) and that tenant has one
 * default agent. There is no members table: ownership is the role model, so
 * the owner column is the whole membership record.
 *
 * Provisioning is idempotent and repairable. Signup provisions, and every
 * session creation (verification, sign-in) re-runs it, because a partial
 * signup - user stored, tenant or agent missing - must repair itself rather
 * than leave an account that can authenticate but owns nothing.
 *
 * The identity is keyed by tenant/agent/conversation elsewhere: a tenant row
 * plus its default agent are what make the conversation namespace
 * `tenant:<t>:agent:<a>:` resolvable, and the conversation key itself is never
 * derived from ambient request state.
 */

import { defaultAgentID } from "./auth-session"
import { logEvent } from "./log"
import { changedRows, validTenantID, type TenancyDatabase } from "./tenancy"

/** The user fields provisioning needs; no password or session material. */
export interface ProvisionableUser {
  id: string
  email: string
  name?: string | null
}

/** Outcome of one idempotent provisioning pass. */
export interface ProvisionedTenant {
  tenantID: string
  agentID: string
  createdTenant: boolean
  createdAgent: boolean
}

const TENANT_NAME_MAX = 200

/** Display name for a new tenant: the person's name, else the address local part. */
function tenantName(user: ProvisionableUser): string {
  const name = user.name?.trim()
  if (name) return name.slice(0, TENANT_NAME_MAX)
  const local = user.email.split("@")[0]?.trim()
  return (local || "Workspace").slice(0, TENANT_NAME_MAX)
}

/**
 * Deterministic id for a tenant's default agent.
 *
 * `agents.id` is a global primary key (migrations/0001_tenancy.sql), so two
 * tenants cannot both hold a row literally named `default`; the legacy
 * default tenant keeps that exact id and every other tenant gets
 * `<tenantID>-default`. The suffix is injective, so ids never collide, and
 * defaultAgentID() still resolves it as the tenant's only agent.
 */
export function defaultAgentIDFor(tenantID: string): string {
  const id = tenantID === "default" ? "default" : `${tenantID}-default`
  if (!validTenantID(id)) throw new Error("tenant id is too long for a default agent id")
  return id
}

/**
 * Whether a tenant id leaves room for the derived default agent id. The id
 * alphabet caps at 64 characters, so a tenant id longer than 56 cannot carry
 * the `-default` suffix; boundaries reject it up front instead of failing
 * later, after the tenant row exists.
 */
export function validDefaultAgentTenantID(tenantID: string): boolean {
  return validTenantID(tenantID) && (tenantID === "default" || validTenantID(`${tenantID}-default`))
}

/**
 * Ensure the user owns a tenant with a default agent, creating whatever is
 * missing. Two callers may race: the tenant insert is one conditional
 * statement (D1 serializes writes), and the agent insert refuses to add a
 * second agent to a tenant, so the read-back is always authoritative.
 */
export async function ensureTenantForUser(
  db: TenancyDatabase,
  user: ProvisionableUser,
): Promise<ProvisionedTenant> {
  const now = Date.now()
  const candidateTenantID = crypto.randomUUID()
  const inserted = await db
    .prepare(
      `INSERT INTO tenants (id, slack_team_id, name, created_at, owner_user_id)
       SELECT ?1, NULL, ?2, ?3, ?4
        WHERE NOT EXISTS (SELECT 1 FROM tenants WHERE owner_user_id = ?4)`,
    )
    .bind(candidateTenantID, tenantName(user), now, user.id)
    .run()

  // The insert is the only writer of this owner's first tenant; when it was
  // skipped, an earlier (possibly partial) signup already created one.
  const tenant = changedRows(inserted) > 0
    ? { id: candidateTenantID }
    : await db
        .prepare("SELECT id FROM tenants WHERE owner_user_id = ?1 ORDER BY created_at, id LIMIT 1")
        .bind(user.id)
        .first<{ id: string }>()
  if (!tenant) throw new Error("tenant provisioning did not produce a tenant")

  let agentID = await defaultAgentID(db, tenant.id)
  let createdAgent = false
  if (!agentID) {
    if (!validDefaultAgentTenantID(tenant.id)) {
      throw new Error("tenant id is too long for a default agent id")
    }
    const agentInsert = await db
      .prepare(
        `INSERT INTO agents (id, tenant_id, name, created_at)
         SELECT ?1, ?2, 'Default agent', ?3
          WHERE NOT EXISTS (SELECT 1 FROM agents WHERE tenant_id = ?2)`,
      )
      .bind(defaultAgentIDFor(tenant.id), tenant.id, now)
      .run()
    createdAgent = changedRows(agentInsert) > 0
    agentID = await defaultAgentID(db, tenant.id)
  }
  if (!agentID) throw new Error("tenant provisioning did not produce a default agent")

  return { tenantID: tenant.id, agentID, createdTenant: changedRows(inserted) > 0, createdAgent }
}

/**
 * Provision from a session: look the user up, then repair the tenant. Returns
 * null when there is no tenancy database or no such user, so a stale session
 * cannot mint a tenant for an id that no longer exists.
 */
export async function provisionSessionTenant(
  env: { TENANCY?: TenancyDatabase },
  session: { userId: string },
): Promise<ProvisionedTenant | null> {
  const db = env.TENANCY
  if (!db) return null
  const user = await db
    .prepare('SELECT id, email, name FROM "user" WHERE id = ?1')
    .bind(session.userId)
    .first<{ id: string; email: string; name: string | null }>()
  if (!user?.email) return null
  return ensureTenantForUser(db, { id: user.id, email: user.email, name: user.name })
}

/** Log a provisioning failure without the address or any credential. */
export function logProvisioningFailure(): void {
  logEvent("auth.provisioning.failed")
}
