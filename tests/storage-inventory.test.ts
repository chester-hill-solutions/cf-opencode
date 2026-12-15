import { beforeEach, describe, expect, test } from "bun:test"
import { runStorageInventoryCli } from "../scripts/storage-inventory"
import {
  QUOTA_STORAGE_UPSERT_SQL,
  d1StorageInventoryDatabase,
  runStorageInventory,
  type D1InventoryDatabase,
  type D1InventoryStatement,
  type InventoryAgent,
  type InventoryBucket,
  type InventoryBucketObject,
  type InventoryBucketPage,
  type InventoryOwnershipHints,
  type StorageInventoryDatabase,
  type StorageOwnershipChange,
  type StorageOwnershipRow,
} from "../src/storage-inventory"

const A1: InventoryAgent = { id: "ag-a1", tenantID: "ten-a" }
const A2: InventoryAgent = { id: "ag-a2", tenantID: "ten-a" }
const B1: InventoryAgent = { id: "ag-b1", tenantID: "ten-b" }
const AGENTS = [A1, A2, B1]
const KEY_PREFIX_A1 = "tenant:ten-a:agent:ag-a1:"
const SEED_A1 = "tenants/ten-a/agents/ag-a1/account/state.tar.gz"

function obj(key: string, size: number): InventoryBucketObject {
  return { key, size }
}

class FakeBucket implements InventoryBucket {
  objects: InventoryBucketObject[]
  pageSize: number
  calls: Array<{ limit?: number; cursor?: string; prefix?: string }> = []
  destructiveCalls = 0

  constructor(objects: InventoryBucketObject[], pageSize = 1000) {
    this.objects = objects.slice()
    this.pageSize = pageSize
  }

  async list(options: { limit?: number; cursor?: string; prefix?: string } = {}): Promise<InventoryBucketPage> {
    this.calls.push(options)
    const limit = Math.min(this.pageSize, options.limit ?? this.pageSize)
    const start = options.cursor ? Number(options.cursor) : 0
    const slice = this.objects.slice(start, start + limit)
    const next = start + slice.length
    const truncated = next < this.objects.length
    return { objects: slice, truncated, ...(truncated ? { cursor: String(next) } : {}) }
  }

  async put(): Promise<never> {
    this.destructiveCalls += 1
    throw new Error("R2 put is forbidden")
  }

  async delete(): Promise<never> {
    this.destructiveCalls += 1
    throw new Error("R2 delete is forbidden")
  }
}

class FakeDatabase implements StorageInventoryDatabase {
  agents: InventoryAgent[]
  rows = new Map<string, StorageOwnershipRow>()
  applyCalls: StorageOwnershipChange[][] = []
  failAfterWrites?: number

  constructor(agents: InventoryAgent[] = AGENTS, rows: StorageOwnershipRow[] = []) {
    this.agents = agents.slice()
    for (const row of rows) this.rows.set(row.objectKey, { ...row })
  }

  async listAgents(): Promise<readonly InventoryAgent[]> {
    return this.agents.slice()
  }

  async listStorageRows(): Promise<readonly StorageOwnershipRow[]> {
    return [...this.rows.values()].map(row => ({ ...row }))
  }

  async applyStorageChanges(changes: readonly StorageOwnershipChange[]): Promise<void> {
    this.applyCalls.push(changes.map(change => ({ ...change })))
    const snapshot = new Map(this.rows)
    try {
      let written = 0
      for (const change of changes) {
        const existing = this.rows.get(change.objectKey)
        if (existing && (existing.tenantID !== change.tenantID || existing.agentID !== change.agentID)) {
          throw new Error("ownership conflict")
        }
        this.rows.set(change.objectKey, { ...change })
        written += 1
        if (this.failAfterWrites !== undefined && written >= this.failAfterWrites) throw new Error("D1 batch failed")
      }
    } catch (error) {
      this.rows = snapshot
      throw error
    }
  }
}

function seedRow(objectKey: string, agent: InventoryAgent, bytes: number): StorageOwnershipRow {
  return { objectKey, tenantID: agent.tenantID, agentID: agent.id, bytes, updatedAt: 1 }
}

describe("R1-8c storage ownership inventory", () => {
  let bucket: FakeBucket
  let database: FakeDatabase

  beforeEach(() => {
    bucket = new FakeBucket([])
    database = new FakeDatabase()
  })

  test("maps seed/checkpoint/source objects from key prefixes, registry and manifests", async () => {
    const namespacedConversation = KEY_PREFIX_A1 + "CA:thread-1"
    bucket.objects = [
      obj(SEED_A1, 100),
      obj(`workspaces/${namespacedConversation}/workspace-1000.tar.gz`, 200),
      obj(`workspaces/${namespacedConversation}/source-1234.patch`, 50),
      obj("workspaces/conv-do-id-2/state-2000.tar.gz", 300),
      obj("workspaces/conv-do-id-3.tar.gz", 400),
      obj("account/state.tar.gz", 75),
    ]
    const hints: InventoryOwnershipHints = {
      conversationOwners: { "conv-do-id-2": { tenantID: A2.tenantID, agentID: A2.id } },
      manifests: {
        [SEED_A1]: { tenantID: A1.tenantID, agentID: A1.id },
        "workspaces/conv-do-id-3.tar.gz": { tenantID: B1.tenantID, agentID: B1.id },
        "account/state.tar.gz": { tenantID: A1.tenantID, agentID: A1.id },
      },
    }
    const report = await runStorageInventory({ bucket, database, hints, now: 1000 })
    expect(report.mode).toBe("dry-run")
    expect(report.scanned).toMatchObject({ pages: 1, objects: 6, agents: 3, existingRows: 0 })
    expect(report.planned.inserts).toHaveLength(6)
    expect(report.planned.updates).toEqual([])
    expect(report.conflicts).toEqual([])
    expect(report.summary).toMatchObject({ known: 6, inserts: 6, unowned: 0, ambiguous: 0, foreign: 0, corrupt: 0 })
    const byKey = new Map(report.planned.inserts.map(plan => [plan.objectKey, plan]))
    expect(byKey.get(SEED_A1)).toMatchObject({
      kind: "seed", tenantID: "ten-a", agentID: "ag-a1", bytes: 100, evidence: ["key_prefix", "manifest"],
    })
    expect(byKey.get(`workspaces/${namespacedConversation}/workspace-1000.tar.gz`)).toMatchObject({
      kind: "checkpoint", conversationID: namespacedConversation, tenantID: "ten-a", agentID: "ag-a1", evidence: ["key_prefix"],
    })
    expect(byKey.get(`workspaces/${namespacedConversation}/source-1234.patch`)).toMatchObject({
      kind: "source", conversationID: namespacedConversation, evidence: ["key_prefix"],
    })
    expect(byKey.get("workspaces/conv-do-id-2/state-2000.tar.gz")).toMatchObject({
      kind: "checkpoint", conversationID: "conv-do-id-2", tenantID: "ten-a", agentID: "ag-a2", evidence: ["registry"],
    })
    expect(byKey.get("workspaces/conv-do-id-3.tar.gz")).toMatchObject({
      tenantID: "ten-b", agentID: "ag-b1", evidence: ["manifest"],
    })
    expect(byKey.get("account/state.tar.gz")).toMatchObject({
      tenantID: "ten-a", agentID: "ag-a1", evidence: ["manifest"],
    })
    expect(report.ownerTotals).toEqual([
      { tenantID: "ten-a", agentID: "ag-a1", objects: 4, bytes: 425 },
      { tenantID: "ten-a", agentID: "ag-a2", objects: 1, bytes: 300 },
      { tenantID: "ten-b", agentID: "ag-b1", objects: 1, bytes: 400 },
    ])
    expect(database.applyCalls).toEqual([])
    expect(database.rows.size).toBe(0)
  })

  test("idempotent re-run inserts once, updates changed bytes, and then reports unchanged", async () => {
    const keys = [SEED_A1, `workspaces/${KEY_PREFIX_A1}CA:t/workspace-1.tar.gz`]
    bucket.objects = [obj(keys[0] as string, 100), obj(keys[1] as string, 200)]
    const first = await runStorageInventory({ bucket, database, apply: true, now: 2000 })
    expect(first.apply).toEqual({ requested: true, committed: true, written: 2, verified: true })
    expect(database.applyCalls).toHaveLength(1)
    expect(database.rows.get(SEED_A1)).toMatchObject({ tenantID: "ten-a", agentID: "ag-a1", bytes: 100, updatedAt: 2000 })

    const second = await runStorageInventory({ bucket, database, apply: true, now: 3000 })
    expect(second.planned.inserts).toEqual([])
    expect(second.planned.updates).toEqual([])
    expect(second.unchanged).toHaveLength(2)
    expect(second.summary).toMatchObject({ unchanged: 2, inserts: 0, updates: 0 })
    expect(second.apply).toEqual({ requested: true, committed: true, written: 0, verified: true })
    expect(database.applyCalls).toHaveLength(1)

    bucket.objects = [obj(keys[0] as string, 150), obj(keys[1] as string, 200)]
    const driftPlan = await runStorageInventory({ bucket, database, now: 4000 })
    expect(driftPlan.planned.updates).toHaveLength(1)
    expect(driftPlan.planned.updates[0]).toMatchObject({
      objectKey: SEED_A1, action: "update", bytes: 150,
      previous: { tenantID: "ten-a", agentID: "ag-a1", bytes: 100 },
    })
    const driftApplied = await runStorageInventory({ bucket, database, apply: true, now: 5000 })
    expect(driftApplied.apply).toEqual({ requested: true, committed: true, written: 1, verified: true })
    expect(database.rows.get(SEED_A1)?.bytes).toBe(150)
    expect(database.applyCalls).toHaveLength(2)
  })

  test("reports ambiguous, unowned, foreign and corrupt objects without attributing them", async () => {
    const conflicts = KEY_PREFIX_A1 + "CA:conflict"
    const ambiguousKey = `workspaces/${conflicts}/workspace-1.tar.gz`
    const duplicateKey = "workspaces/duplicate/workspace-1.tar.gz"
    bucket.objects = [
      obj("workspaces/unknown-conversation/workspace-1.tar.gz", 10),
      obj("account/state.tar.gz", 11),
      obj(ambiguousKey, 12),
      obj("workspaces/conv/checks/request.json", 13),
      obj("other/object.bin", 14),
      obj("tenants/ten-a/agents/missing/account/state.tar.gz", 15),
      obj("tenants/BAD ID/agents/missing/account/state.tar.gz", 16),
      obj("workspaces/empty/workspace-1.tar.gz", 0),
      obj("workspaces/bad-size/workspace-1.tar.gz", -1),
      obj(duplicateKey, 20),
      obj(duplicateKey, 21),
    ]
    const hints: InventoryOwnershipHints = {
      conversationOwners: { [conflicts]: { tenantID: A2.tenantID, agentID: A2.id } },
    }
    const report = await runStorageInventory({ bucket, database, hints, now: 1000 })
    expect(report.planned.inserts).toEqual([])
    expect(report.excluded.unowned.map(entry => entry.objectKey).sort()).toEqual([
      "account/state.tar.gz", "workspaces/unknown-conversation/workspace-1.tar.gz",
    ])
    expect(report.excluded.ambiguous).toEqual([
      expect.objectContaining({
        objectKey: ambiguousKey,
        reason: "conflicting_ownership_evidence",
        candidates: [
          { tenantID: "ten-a", agentID: "ag-a1", sources: ["key_prefix"] },
          { tenantID: "ten-a", agentID: "ag-a2", sources: ["registry"] },
        ],
      }),
    ])
    expect(report.excluded.foreign).toEqual(expect.arrayContaining([
      expect.objectContaining({ objectKey: "workspaces/conv/checks/request.json", reason: "out_of_scope_workspace_object" }),
      expect.objectContaining({ objectKey: "other/object.bin", reason: "unsupported_key_layout" }),
      expect.objectContaining({ objectKey: "tenants/ten-a/agents/missing/account/state.tar.gz", reason: "agent_not_registered" }),
    ]))
    expect(report.excluded.foreign).toHaveLength(3)
    expect(report.excluded.corrupt).toEqual(expect.arrayContaining([
      expect.objectContaining({ objectKey: "tenants/BAD ID/agents/missing/account/state.tar.gz", reason: "invalid_owner_id" }),
      expect.objectContaining({ objectKey: "workspaces/empty/workspace-1.tar.gz", reason: "empty_object" }),
      expect.objectContaining({ objectKey: "workspaces/bad-size/workspace-1.tar.gz", reason: "invalid_size" }),
      expect.objectContaining({ objectKey: duplicateKey, reason: "duplicate_conflicting_size" }),
    ]))
    expect(report.excluded.corrupt).toHaveLength(4)
    expect(report.summary).toMatchObject({ known: 0, unowned: 2, ambiguous: 1, foreign: 3, corrupt: 4 })
    const applied = await runStorageInventory({ bucket, database, hints, apply: true, now: 2000 })
    expect(applied.apply).toEqual({ requested: true, committed: true, written: 0, verified: true })
    expect(database.applyCalls).toEqual([])
    expect(database.rows.size).toBe(0)
  })

  test("follows every R2 listing page and cursor", async () => {
    const objects = [obj(SEED_A1, 30)]
    objects.push(...Array.from({ length: 6 }, (_, index) => obj(`workspaces/${KEY_PREFIX_A1}CA:p${index}/workspace-1.tar.gz`, 20 + index)))
    bucket = new FakeBucket(objects, 2)
    const report = await runStorageInventory({ bucket, database, now: 1000 })
    expect(report.scanned.pages).toBe(4)
    expect(report.scanned.objects).toBe(7)
    expect(report.summary.inserts).toBe(7)
    expect(bucket.calls.map(call => call.cursor)).toEqual([undefined, "2", "4", "6"])
    expect(report.planned.inserts.map(plan => plan.bytes).sort((a, b) => a - b)).toEqual([20, 21, 22, 23, 24, 25, 30])
  })

  test("dry-run plans changes and writes nothing to D1", async () => {
    bucket.objects = [obj(SEED_A1, 100)]
    const report = await runStorageInventory({ bucket, database, apply: false, now: 1000 })
    expect(report.mode).toBe("dry-run")
    expect(report.planned.inserts).toHaveLength(1)
    expect(report.apply).toEqual({ requested: false, committed: false, written: 0, verified: false })
    expect(database.applyCalls).toEqual([])
    expect(database.rows.size).toBe(0)
  })

  test("apply writes only known objects and leaves excluded objects unattributed", async () => {
    const knownKey = `workspaces/${KEY_PREFIX_A1}CA:known/workspace-1.tar.gz`
    const unownedKey = "workspaces/unowned/workspace-1.tar.gz"
    const foreignKey = "workspaces/foreign/checks/request.json"
    bucket.objects = [obj(SEED_A1, 100), obj(knownKey, 200), obj(unownedKey, 30), obj(foreignKey, 40)]
    const report = await runStorageInventory({ bucket, database, apply: true, now: 1000 })
    expect(report.apply).toEqual({ requested: true, committed: true, written: 2, verified: true })
    expect([...database.rows.keys()].sort()).toEqual([SEED_A1, knownKey].sort())
    expect(database.rows.has(unownedKey)).toBe(false)
    expect(database.rows.has(foreignKey)).toBe(false)
    expect(report.summary).toMatchObject({ known: 2, inserts: 2, unowned: 1, foreign: 1 })
  })

  test("reports failure, rolls back a partial apply, and keeps the plan for retry", async () => {
    const existing = seedRow("tenants/ten-a/agents/ag-a1/account/existing", A1, 5)
    database = new FakeDatabase(AGENTS, [existing])
    database.failAfterWrites = 1
    bucket.objects = [obj(SEED_A1, 100), obj(`workspaces/${KEY_PREFIX_A1}CA:fail/workspace-1.tar.gz`, 200)]
    const report = await runStorageInventory({ bucket, database, apply: true, now: 1000 })
    expect(report.apply).toEqual({
      requested: true, committed: false, written: 0, verified: false, error: "D1 batch failed",
    })
    expect(report.summary.inserts).toBe(2)
    expect(report.planned.inserts).toHaveLength(2)
    expect([...database.rows.keys()]).toEqual([existing.objectKey])
    expect(database.rows.get(existing.objectKey)).toEqual(existing)
    expect(database.applyCalls).toHaveLength(1)
  })

  test("never overwrites conflicting ownership or deletes rows and R2 objects", async () => {
    const conflictKey = SEED_A1
    const orphanKey = "tenants/ten-a/agents/ag-a1/account/orphan.tar.gz"
    const conflictRow = seedRow(conflictKey, B1, 99)
    const orphanRow = seedRow(orphanKey, A1, 77)
    database = new FakeDatabase(AGENTS, [conflictRow, orphanRow])
    bucket.objects = [obj(conflictKey, 100), obj("workspaces/unowned/workspace-1.tar.gz", 20)]
    const after = await runStorageInventory({ bucket, database, apply: true, now: 1000 })
    expect(after.conflicts).toEqual([
      expect.objectContaining({
        objectKey: conflictKey, reason: "existing_owner_mismatch",
        existing: conflictRow, tenantID: "ten-a", agentID: "ag-a1",
      }),
    ])
    expect(after.orphanedRows).toEqual([orphanRow])
    expect(after.summary).toMatchObject({ conflicts: 1, orphanedRows: 1, inserts: 0 })
    expect(after.apply).toEqual({ requested: true, committed: true, written: 0, verified: true })
    expect(database.rows.get(conflictKey)).toEqual(conflictRow)
    expect(database.rows.get(orphanKey)).toEqual(orphanRow)
    expect(database.applyCalls).toEqual([])
    expect(bucket.destructiveCalls).toBe(0)
    expect(bucket.objects).toHaveLength(2)
  })

  test("D1 adapter batches guarded upserts and never emits destructive SQL", async () => {
    const statements: Array<{ sql: string; params: unknown[] }> = []
    let batchCount = 0
    class Statement implements D1InventoryStatement {
      SQL: string
      params: unknown[]
      constructor(sql: string, params: unknown[] = []) { this.SQL = sql; this.params = params }
      bind(...values: unknown[]): D1InventoryStatement {
        return new Statement(this.SQL, values)
      }
      async all<T = unknown>(): Promise<{ results: T[] }> {
        if (this.SQL.includes("FROM agents")) return { results: [{ id: A1.id, tenantID: A1.tenantID }] as T[] }
        if (this.SQL.includes("FROM quota_storage_objects")) return { results: [] as T[] }
        throw new Error(`unexpected select: ${this.SQL}`)
      }
    }
    const d1: D1InventoryDatabase = {
      prepare(query: string) { return new Statement(query) },
      async batch(items: D1InventoryStatement[]) {
        batchCount += 1
        for (const item of items) {
          const statement = item as Statement
          statements.push({ sql: statement.SQL, params: [...statement.params] })
        }
      },
    }
    const adapter = d1StorageInventoryDatabase(d1)
    expect(await adapter.listAgents()).toEqual([{ id: A1.id, tenantID: A1.tenantID }])
    await adapter.applyStorageChanges([{
      objectKey: SEED_A1, tenantID: A1.tenantID, agentID: A1.id, bytes: 100, updatedAt: 1234,
    }])
    expect(batchCount).toBe(1)
    expect(statements).toHaveLength(1)
    expect(statements[0]).toEqual({ sql: QUOTA_STORAGE_UPSERT_SQL, params: [SEED_A1, A1.tenantID, A1.id, 100, 1234] })
    expect(statements[0]?.sql).not.toMatch(/\b(DELETE|DROP|ALTER|TRUNCATE)\b/i)
    expect(statements[0]?.sql).toContain("WHERE quota_storage_objects.tenant_id = excluded.tenant_id")
    await adapter.applyStorageChanges([])
    expect(batchCount).toBe(1)
  })
})

describe("R1-8c storage ownership inventory CLI", () => {
  const snapshot = JSON.stringify({
    schemaVersion: 1,
    objects: [obj(SEED_A1, 100)],
    agents: [A1],
    existingRows: [],
  })

  test("dry-run prints a report and never calls the apply writer", async () => {
    let output = ""
    let applied = 0
    const code = await runStorageInventoryCli(["--snapshot", "snapshot.json", "--now", "1234"], {
      readText: async () => snapshot,
      applyChanges: async () => { applied += 1 },
      stdout: text => { output += text },
      stderr: () => undefined,
    })
    expect(code).toBe(0)
    expect(applied).toBe(0)
    const report = JSON.parse(output) as { mode: string; planned: { inserts: Array<{ objectKey: string }> }; apply: { requested: boolean } }
    expect(report.mode).toBe("dry-run")
    expect(report.planned.inserts).toEqual([expect.objectContaining({ objectKey: SEED_A1 })])
    expect(report.apply.requested).toBe(false)
  })

  test("apply sends only planned changes through the injected writer and verifies the result", async () => {
    let output = ""
    const calls: Array<{ databaseID: string; changes: readonly StorageOwnershipChange[] }> = []
    const code = await runStorageInventoryCli(
      ["--snapshot", "snapshot.json", "--apply", "--database-id", "db-id", "--now", "1234"],
      {
        readText: async () => snapshot,
        applyChanges: async input => { calls.push(input) },
        stdout: text => { output += text },
        stderr: () => undefined,
      },
    )
    expect(code).toBe(0)
    expect(calls).toHaveLength(1)
    expect(calls[0]?.databaseID).toBe("db-id")
    expect(calls[0]?.changes).toEqual([
      { objectKey: SEED_A1, tenantID: "ten-a", agentID: "ag-a1", bytes: 100, updatedAt: 1234 },
    ])
    const report = JSON.parse(output) as { apply: Record<string, unknown> }
    expect(report.apply).toEqual({ requested: true, committed: true, written: 1, verified: true })
  })

  test("refuses malformed snapshots without writing", async () => {
    let error = ""
    const code = await runStorageInventoryCli(["--snapshot", "bad.json"], {
      readText: async () => "{not json",
      applyChanges: async () => { throw new Error("must not write") },
      stdout: () => undefined,
      stderr: text => { error += text },
    })
    expect(code).toBe(1)
    expect(error).toContain("snapshot is not valid JSON")
  })
})
