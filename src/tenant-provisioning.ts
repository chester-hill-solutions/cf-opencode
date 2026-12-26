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
import { provisionLayout, provisioning, ProvisionStep, TenantName, AgentKey } from "./blood/api-tenant-provisioning"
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

/** Keep private strings and JS code-unit slicing on the host. */
function tenantName(user: ProvisionableUser): string {
  const { limit, fallback } = provisionLayout()
  const name = user.name?.trim() ?? ""
  if (provisioning.name(!!name, false) === TenantName.Use) return name.slice(0, limit)
  const local = user.email.split("@")[0]?.trim() ?? ""
  return (provisioning.name(!!local, true) === TenantName.Use ? local : fallback).slice(0, limit)
}

function agentKey(tenantID: string, validateTenant: boolean): string | null {
  const { legacy, suffix } = provisionLayout()
  const valid = !validateTenant || validTenantID(tenantID)
  const candidate = valid ? `${tenantID}${suffix}` : ""
  switch (provisioning.id(valid, tenantID === legacy, valid && validTenantID(candidate))) {
    case AgentKey.Invalid: return null
    case AgentKey.Legacy: return legacy
    case AgentKey.Suffixed: return candidate
  }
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
  const id = agentKey(tenantID, false)
  if (!id) throw new Error(provisionLayout().invalid)
  return id
}

/**
 * Whether a tenant id leaves room for the derived default agent id. The id
 * alphabet caps at 64 characters, so a tenant id longer than 56 cannot carry
 * the `-default` suffix; boundaries reject it up front instead of failing
 * later, after the tenant row exists.
 */
export function validDefaultAgentTenantID(tenantID: string): boolean {
  return agentKey(tenantID, true) !== null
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
  const next = provisioning.next(ProvisionStep.InsertTenant, provisioning.created(changedRows(inserted)))
  const tenant = next === ProvisionStep.LookupAgent
    ? { id: candidateTenantID }
    : await db
        .prepare("SELECT id FROM tenants WHERE owner_user_id = ?1 ORDER BY created_at, id LIMIT 1")
        .bind(user.id)
        .first<{ id: string }>()
  if (!provisioning.hasTenant(tenant)) {
    throw new Error(provisionLayout().missingTenant)
  }
  const tenantID = tenant.id

  let agentID = await defaultAgentID(db, tenantID)
  let createdAgent = false
  if (!provisioning.hasAgent(ProvisionStep.LookupAgent, agentID)) {
    if (!validDefaultAgentTenantID(tenantID)) {
      throw new Error(provisionLayout().invalid)
    }
    const agentInsert = await db
      .prepare(
        `INSERT INTO agents (id, tenant_id, name, created_at)
         SELECT ?1, ?2, 'Default agent', ?3
          WHERE NOT EXISTS (SELECT 1 FROM agents WHERE tenant_id = ?2)`,
      )
      .bind(defaultAgentIDFor(tenantID), tenantID, now)
      .run()
    createdAgent = provisioning.created(changedRows(agentInsert))
    const step = provisioning.next(ProvisionStep.InsertAgent, createdAgent)
    if (step !== ProvisionStep.ReadBack) throw new Error(provisionLayout().missingAgent)
    agentID = await defaultAgentID(db, tenantID)
    if (!provisioning.hasAgent(step, agentID)) throw new Error(provisionLayout().missingAgent)
  }

  return { tenantID, agentID, createdTenant: provisioning.created(changedRows(inserted)), createdAgent }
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
  if (!provisioning.hasDatabase(db)) return null
  const user = await db
    .prepare('SELECT id, email, name FROM "user" WHERE id = ?1')
    .bind(session.userId)
    .first<{ id: string; email: string; name: string | null }>()
  if (!provisioning.hasUser(user)) return null
  return ensureTenantForUser(db, { id: user.id, email: user.email, name: user.name })
}

/** Log a provisioning failure without the address or any credential. */
export function logProvisioningFailure(): void {
  logEvent("auth.provisioning.failed")
}
