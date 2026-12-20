import { verifySessionOwner } from "../../src/conversation/session-owner"
import { Database, type SQLQueryBindings } from "bun:sqlite"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { conversationKey } from "../../src/tenancy"
import type { QuotaDatabase } from "../../src/tenancy-quota"
import { openStandaloneConversationStorage, provisionStandaloneConversationStorage } from "../../scripts/standalone-conversation-storage"
import { standaloneLeaseRenewal, type StandaloneLeaseBinding } from "../../scripts/standalone-lease-renewal"
import { createSettingsActivation } from "../../scripts/standalone-settings-authority"
import { openStandaloneWorkspaceOwnership } from "../../scripts/standalone-workspace-ownership"

export const scope = conversationKey({ tenantID: "tenant", agentID: "agent" }, "lease")
export const turn = { sessionID: "session", turnID: "turn", operationID: "original-turn" }

// Only the SQL surface used by the quota authority. Execute the product UPDATE,
// including capacity predicates, against local synthetic rows.
export function settings(db: Database, afterUpdate: () => void): QuotaDatabase {
  return {
    prepare(sql) {
      return {
        bind(...values) {
          return {
            async first<T>() {
              const result = db.query<T, SQLQueryBindings[]>(sql).get(...values as SQLQueryBindings[])
              if (sql.includes("UPDATE quota_leases")) afterUpdate()
              return result
            },
            async run() { throw new Error("Unexpected mutation") },
            async all() { throw new Error("Unexpected scan") },
          }
        },
      }
    },
    async batch() { throw new Error("Unexpected batch") },
  }
}

function seed(db: Database, pin: StandaloneLeaseBinding["request"]) {
  db.exec(`
    CREATE TABLE agents (id, tenant_id);
    CREATE TABLE tenants (id);
    CREATE TABLE tenant_quota_policies (tenant_id, max_containers, container_minutes_daily);
    CREATE TABLE agent_quota_policies (tenant_id, agent_id, max_containers);
    CREATE TABLE account_quota_policies (id, max_containers);
    CREATE TABLE quota_leases (lease_id PRIMARY KEY, tenant_id, agent_id, acquired_at, renewed_at, expires_at, metered_until);
    CREATE TABLE container_minute_intervals (tenant_id, started_at, ended_at);
    INSERT INTO agents VALUES ('agent','tenant');
    INSERT INTO tenants VALUES ('tenant');
    INSERT INTO tenant_quota_policies VALUES ('tenant',1,NULL);
    INSERT INTO account_quota_policies VALUES ('account',2);
  `)
  db.query("INSERT INTO quota_leases VALUES (?, 'tenant', 'agent', ?, ?, ?, ?)").run(
    scope, pin.acquiredAt, pin.renewedAt, pin.expiresAt, pin.renewedAt,
  )
}

export async function setup() {
  const root = await mkdtemp(join(tmpdir(), "renew-only-"))
  await provisionStandaloneConversationStorage(root)
  const db = new Database(":memory:")
  const now = Date.now()
  const request = { turn, requestID: crypto.randomUUID(), acquiredAt: now - 60_000, renewedAt: now - 30_000, expiresAt: now + 60_000 }
  seed(db, request)
  let updates = 0
  const quota = settings(db, () => { updates++ })
  async function open() {
    const handle = await openStandaloneConversationStorage(root, scope)
    await verifySessionOwner(handle, true)
    const activation = createSettingsActivation(scope, () => true)
    const workspace = await openStandaloneWorkspaceOwnership(handle)
    await workspace.bindTurn(turn)
    const binding = { activation, request, quota }
    const close = async () => { activation.retire(); await handle.close() }
    return { handle, binding, workspace, close, ...standaloneLeaseRenewal(handle, binding) }
  }
  const host = await open()
  const held = { version: 1, desired: "held", status: "acknowledged", requestStartedAt: request.renewedAt, acknowledgedUntil: request.expiresAt }
  await host.handle.storage.put("containerLease", held)
  return {
    root, host, held, open, db, updates: () => updates,
    rows: () => db.query("SELECT * FROM quota_leases ORDER BY lease_id").all(),
    async close() { await host.close(); db.close(); await rm(root, { recursive: true, force: true }) },
  }
}
