import { expect, test } from "bun:test"
import { Database, type SQLQueryBindings } from "bun:sqlite"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { conversationKey } from "../src/tenancy"
import { LEASE_TTL_MS, type QuotaDatabase } from "../src/tenancy-quota"
import { openStandaloneConversationStorage, provisionStandaloneConversationStorage } from "../scripts/standalone-conversation-storage"
import { standaloneLeaseRenewal, type StandaloneLeaseBinding } from "../scripts/standalone-lease-renewal"
import { createSettingsActivation } from "../scripts/standalone-settings-authority"
import { openStandaloneWorkspaceOwnership } from "../scripts/standalone-workspace-ownership"

const scope = conversationKey({ tenantID: "tenant", agentID: "agent" }, "lease")
const turn = { sessionID: "session", turnID: "turn", operationID: "original-turn" }

// Only the SQL surface used by the quota authority. Execute the product UPDATE,
// including capacity predicates, against local synthetic rows.
function settings(db: Database, afterUpdate: () => void): QuotaDatabase {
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

async function setup() {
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
    host, held, open, db, updates: () => updates,
    rows: () => db.query("SELECT * FROM quota_leases ORDER BY lease_id").all(),
    async close() { await host.close(); db.close(); await rm(root, { recursive: true, force: true }) },
  }
}

test("renew-only Settings binding commits one original receipt across duplicate delivery and SQLite reopen", async () => {
  const f = await setup()
  try {
    const first = await f.host.renew()
    if (first.kind !== "renewed") throw new Error(first.kind)
    expect(first.expiresAt).toBe(first.renewedAt + LEASE_TTL_MS)
    expect(f.rows()).toEqual([{
      lease_id: scope, tenant_id: "tenant", agent_id: "agent", acquired_at: f.host.binding.request.acquiredAt,
      renewed_at: first.renewedAt, metered_until: first.renewedAt, expires_at: first.expiresAt,
    }])
    expect(await f.host.renew()).toEqual(first)
    await f.host.close()
    const cold = await f.open()
    try {
      expect(await cold.renew()).toEqual(first)
      expect(await cold.handle.storage.get("containerLease")).toMatchObject({ acknowledgedUntil: first.expiresAt })
      const changed = { ...cold.binding.request, expiresAt: first.expiresAt }
      await expect(standaloneLeaseRenewal(cold.handle, { ...cold.binding, request: changed }).renew()).rejects.toThrow("identity")
      expect(f.updates()).toBe(1)
    } finally { await cold.close() }
  } finally { await f.close() }
})

test.each([
  ["missing", "DELETE FROM quota_leases"],
  ["expired", "UPDATE quota_leases SET expires_at = 1"],
  ["replaced", "UPDATE quota_leases SET acquired_at = acquired_at + 1"],
  ["sibling", "UPDATE quota_leases SET agent_id = 'other'"],
])("renew-only refuses a %s quota lease without acquiring", async (_, sql) => {
  const f = await setup()
  try {
    f.db.exec(sql)
    const before = f.rows()
    expect(await f.host.renew()).toEqual({ kind: "not_found" })
    expect(f.rows()).toEqual(before)
    expect(await f.host.handle.storage.get("containerLease")).toEqual(f.held)
  } finally { await f.close() }
})

test("renew-only respects a reduced tenant cap and replays the original denial", async () => {
  const f = await setup()
  try {
    f.db.exec("INSERT INTO quota_leases SELECT 'other', tenant_id, agent_id, acquired_at, renewed_at, expires_at, metered_until FROM quota_leases")
    const before = f.rows()
    const refusal = await f.host.renew()
    expect(refusal).toMatchObject({ kind: "refused", refusal: { quota: { scope: "tenant", limit: "containers" } } })
    f.db.exec("UPDATE tenant_quota_policies SET max_containers = 3")
    expect(await f.host.renew()).toEqual(refusal)
    expect(f.rows()).toEqual(before)
    expect(f.updates()).toBe(1)
  } finally { await f.close() }
})

test("renew-only leaves a lost Settings reply unknown across reopen and never resends", async () => {
  const f = await setup()
  try {
    const { handle, binding } = f.host
    const quota = settings(f.db, () => { throw new Error("response lost after UPDATE") })
    expect(await standaloneLeaseRenewal(handle, { ...binding, quota }).renew()).toEqual({ kind: "unknown" })
    const after = f.rows()
    expect(after[0]).not.toMatchObject({ expires_at: binding.request.expiresAt })
    await f.host.close()
    const cold = await f.open()
    try {
      expect(await cold.renew()).toEqual({ kind: "unknown" })
      const request = { ...binding.request, requestID: crypto.randomUUID() }
      expect(await standaloneLeaseRenewal(cold.handle, { ...cold.binding, request }).renew()).toEqual({ kind: "unknown" })
      expect(f.rows()).toEqual(after)
      expect(f.updates()).toBe(0)
      expect(await cold.handle.storage.get("containerLease")).toEqual(f.held)
    } finally { await cold.close() }
  } finally { await f.close() }
})

test("renew-only refuses absent authority, sibling activation, retired activation and replaced workspace turn", async () => {
  const f = await setup()
  const sibling = createSettingsActivation(scope + "-other", () => true)
  try {
    const { binding, handle, workspace, renew } = f.host
    expect(() => standaloneLeaseRenewal(handle)).toThrow("unsupported")
    expect(() => standaloneLeaseRenewal(handle, { ...binding, activation: sibling })).toThrow("owner mismatch")
    await workspace.bindTurn({ ...turn, operationID: "replacement" })
    await expect(renew()).rejects.toThrow()
    await workspace.bindTurn(turn)
    binding.activation.retire()
    await expect(renew()).rejects.toThrow()
    expect(f.updates()).toBe(0)
  } finally { sibling.retire(); await f.close() }
})

test("renew-only requires a live acknowledged local lease before consulting Settings", async () => {
  const f = await setup()
  try {
    const { handle, renew } = f.host
    for (const state of [{ desired: "released" }, { status: "pending" }, { acknowledgedUntil: 1 }, { errorCode: "capacity" }]) {
      await handle.storage.put("containerLease", { ...f.held, ...state })
      expect(await renew()).toEqual({ kind: "not_found" })
    }
    await handle.storage.delete("containerLease")
    expect(await renew()).toEqual({ kind: "not_found" })
    expect(f.updates()).toBe(0)
  } finally { await f.close() }
})

test("renew-only retirement after the Settings update fences local acknowledgement and retains uncertainty", async () => {
  const f = await setup()
  try {
    const { binding, handle } = f.host
    const quota = settings(f.db, () => binding.activation.retire())
    await expect(standaloneLeaseRenewal(handle, { ...binding, quota }).renew()).rejects.toThrow()
    expect(await handle.storage.get("containerLease")).toEqual(f.held)
    await f.host.close()
    const cold = await f.open()
    try {
      expect(await cold.renew()).toEqual({ kind: "unknown" })
      expect(f.updates()).toBe(0)
    } finally { await cold.close() }
  } finally { await f.close() }
})
