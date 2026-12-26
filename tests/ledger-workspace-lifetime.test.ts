import { expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { acquireLedgerWorkspace, bindLedgerWorkspace, ownerKey } from "../bench/hybrid/storage/ledger-workspace-lifetime"
import {
  acquireWorkspaceLifecycle, bindWorkspaceLifecycle, WORKSPACE_LIFECYCLE_LEGACY_SCAN_LIMIT,
  WORKSPACE_LIFECYCLE_OWNER_KEY, WORKSPACE_LIFECYCLE_PENDING_INDEX_META_KEY,
  WORKSPACE_LIFECYCLE_PENDING_INDEX_PREFIX, WORKSPACE_LIFECYCLE_PENDING_LIST_LIMIT,
  type WorkspaceLifecycleStore,
} from "../scripts/standalone-workspace-lifecycle"
import {
  openStandaloneWorkspaceLedger, provisionStandaloneWorkspaceLedger, StandaloneLedgerStaleGenerationError,
  type StandaloneLedgerFence, type StandaloneLedgerTransaction,
} from "../scripts/standalone-workspace-ledger"

type Opened = Awaited<ReturnType<typeof openStandaloneWorkspaceLedger>>
type WriteCounts = { puts: string[]; deletes: string[] }

function storeOf(getLedger: () => Opened | undefined, counts?: WriteCounts): WorkspaceLifecycleStore {
  return {
    get fence(): StandaloneLedgerFence {
      const ledger = getLedger()
      if (!ledger) throw new Error("Standalone ledger is closed")
      return ledger.fence
    },
    transaction: <T>(
      run: (tx: StandaloneLedgerTransaction) => Promise<T>,
      current?: () => boolean,
      expectedFence?: StandaloneLedgerFence,
    ) => {
      const ledger = getLedger()
      if (!ledger) throw new Error("Standalone ledger is closed")
      if (!counts) return ledger.transaction(run, current, expectedFence)
      return ledger.transaction(async tx => run({
        get: tx.get,
        list: tx.list,
        put: async (key, value) => { counts.puts.push(key); await tx.put(key, value) },
        delete: async key => { counts.deletes.push(key); return tx.delete(key) },
      }), current, expectedFence)
    },
  }
}

function databaseDigest(path: string): Promise<string> {
  return readFile(path).then(bytes => createHash("sha256").update(bytes).digest("hex"))
}

test("fixture wrapper exposes the shared #485 lifecycle adapter and its pending-scan bound", () => {
  expect(acquireLedgerWorkspace).toBe(acquireWorkspaceLifecycle)
  expect(bindLedgerWorkspace).toBe(bindWorkspaceLifecycle)
  expect(ownerKey).toBe(WORKSPACE_LIFECYCLE_OWNER_KEY)
  expect(WORKSPACE_LIFECYCLE_OWNER_KEY).toBe("workspace-lifecycle:v1:owner")
  expect(WORKSPACE_LIFECYCLE_PENDING_LIST_LIMIT).toBe(256)
  expect(WORKSPACE_LIFECYCLE_LEGACY_SCAN_LIMIT).toBe(1000)
})

test("production ledger fence rejects stale workspace handles and drains disposal once", async () => {
  const directory = await mkdtemp(join(tmpdir(), "ledger-workspace-lifetime-"))
  let ledger: Opened | undefined
  try {
    await provisionStandaloneWorkspaceLedger(directory)
    ledger = await openStandaloneWorkspaceLedger(directory)
    const store = storeOf(() => ledger)
    const acquired = await acquireWorkspaceLifecycle(store)
    expect(acquired.generation).toBe(ledger.fence.generation)
    let disconnects = 0
    const stale = bindWorkspaceLifecycle(store, acquired, () => { disconnects++ })
    const pendingKey = "workspace-tool:v1:pending"
    await stale.ledger.transaction(tx => tx.put(pendingKey, { result: { status: "unknown" } }))
    expect(await stale.status()).toBe("active")

    // A reopened production ledger allocates the next generation; the old
    // handle fails its expectedFence check before any callback or write.
    await ledger.close()
    ledger = await openStandaloneWorkspaceLedger(directory)
    const takeover = await acquireWorkspaceLifecycle(store)
    expect(takeover.generation).toBe(acquired.generation + 1)
    expect(takeover.ownerNonce).not.toBe(acquired.ownerNonce)
    let staleLedgerCallbacks = 0
    await expect(stale.ledger.transaction(async tx => {
      staleLedgerCallbacks++
      await tx.put("workspace-tool:v1:stale", { result: { status: "unknown" } })
    })).rejects.toBeInstanceOf(StandaloneLedgerStaleGenerationError)
    expect(staleLedgerCallbacks).toBe(0)
    await expect(stale.effect(async () => { throw new Error("stale effect ran") }))
      .rejects.toBeInstanceOf(StandaloneLedgerStaleGenerationError)
    await expect(stale.dispose()).rejects.toBeInstanceOf(StandaloneLedgerStaleGenerationError)
    expect(disconnects).toBe(0)

    const handle = bindWorkspaceLifecycle(store, takeover, () => { disconnects++ })
    expect(await handle.status()).toBe("active")
    expect(await handle.dispose()).toBe("draining")
    expect(disconnects).toBe(0)
    await expect(handle.ledger.transaction(tx => tx.put("workspace-tool:v1:new", { result: { status: "unknown" } })))
      .rejects.toThrow("workspace closing")
    await expect(handle.effect(async () => "late")).rejects.toThrow("workspace closing")
    expect(await handle.ledger.transaction(tx => tx.get(pendingKey)))
      .toEqual({ result: { status: "unknown" } })

    await handle.ledger.transaction(tx => tx.put(pendingKey, { result: { status: "committed" } }))
    expect(await handle.status()).toBe("released")
    expect(disconnects).toBe(1)
    expect(await handle.dispose()).toBe("released")
    expect(disconnects).toBe(1)
    await expect(handle.effect(async () => "released")).rejects.toThrow("workspace closing")
  } finally {
    await ledger?.close().catch(() => undefined)
    await rm(directory, { recursive: true, force: true })
  }
}, 30_000)

test("wrong same-generation nonce refuses before callbacks or writes", async () => {
  const directory = await mkdtemp(join(tmpdir(), "ledger-workspace-nonce-"))
  let ledger: Opened | undefined
  try {
    await provisionStandaloneWorkspaceLedger(directory)
    ledger = await openStandaloneWorkspaceLedger(directory)
    const store = storeOf(() => ledger)
    const acquired = await acquireWorkspaceLifecycle(store)
    const databasePath = join(directory, "workspace-tools.sqlite")
    const before = await databaseDigest(databasePath)
    let callbacks = 0, disconnects = 0
    const wrong = bindWorkspaceLifecycle(store, {
      generation: acquired.generation, ownerNonce: acquired.ownerNonce + "-wrong",
    }, () => { disconnects++ })
    for (const operation of [
      () => wrong.status(),
      () => wrong.effect(async () => { callbacks++; return "ran" }),
      () => wrong.dispose(),
      () => wrong.ledger.transaction(async tx => {
        callbacks++
        await tx.put("workspace-tool:v1:wrong", { result: { status: "unknown" } })
      }),
    ]) {
      await expect(operation()).rejects.toBeInstanceOf(StandaloneLedgerStaleGenerationError)
    }
    expect(callbacks).toBe(0)
    expect(disconnects).toBe(0)
    expect(await databaseDigest(databasePath)).toBe(before)
  } finally {
    await ledger?.close().catch(() => undefined)
    await rm(directory, { recursive: true, force: true })
  }
}, 30_000)

test("active status and read paths issue zero ledger writes; released reads stay zero-write", async () => {
  const directory = await mkdtemp(join(tmpdir(), "ledger-workspace-read-"))
  let ledger: Opened | undefined
  try {
    await provisionStandaloneWorkspaceLedger(directory)
    ledger = await openStandaloneWorkspaceLedger(directory)
    const store = storeOf(() => ledger)
    const acquired = await acquireWorkspaceLifecycle(store)
    let disconnects = 0
    const handle = bindWorkspaceLifecycle(store, acquired, () => { disconnects++ })
    const receiptKey = "workspace-tool:v1:receipt"
    await handle.ledger.transaction(tx => tx.put(receiptKey, { result: { status: "committed" } }))
    const databasePath = join(directory, "workspace-tools.sqlite")
    const afterWrite = await databaseDigest(databasePath)
    expect(await handle.status()).toBe("active")
    expect(await handle.ledger.transaction(tx => tx.get(receiptKey))).toEqual({ result: { status: "committed" } })
    expect(await handle.effect(async () => "read-only-effect")).toBe("read-only-effect")
    expect(await databaseDigest(databasePath)).toBe(afterWrite)
    expect(await handle.dispose()).toBe("released")
    expect(disconnects).toBe(1)
    const released = await databaseDigest(databasePath)
    expect(await handle.status()).toBe("released")
    expect(await handle.ledger.transaction(tx => tx.get(receiptKey))).toEqual({ result: { status: "committed" } })
    expect(await handle.dispose()).toBe("released")
    expect(disconnects).toBe(1)
    expect(await databaseDigest(databasePath)).toBe(released)
  } finally {
    await ledger?.close().catch(() => undefined)
    await rm(directory, { recursive: true, force: true })
  }
}, 30_000)

test("more than 256 committed receipts do not block dispose release", async () => {
  const directory = await mkdtemp(join(tmpdir(), "ledger-workspace-committed-"))
  let ledger: Opened | undefined
  try {
    await provisionStandaloneWorkspaceLedger(directory)
    ledger = await openStandaloneWorkspaceLedger(directory)
    const store = storeOf(() => ledger)
    const acquired = await acquireWorkspaceLifecycle(store)
    let disconnects = 0
    const handle = bindWorkspaceLifecycle(store, acquired, () => { disconnects++ })
    await handle.ledger.transaction(async tx => {
      for (let index = 0; index < 257; index++) {
        await tx.put("workspace-tool:v1:committed-" + index, { result: { status: "committed" } })
      }
    })
    expect((await ledger.transaction(tx => tx.list({ prefix: WORKSPACE_LIFECYCLE_PENDING_INDEX_PREFIX }))).size).toBe(0)
    expect((await ledger.transaction(tx => tx.list({ prefix: "workspace-tool:v1:", limit: 1000 }))).size).toBe(257)
    expect(await handle.status()).toBe("active")
    expect(await handle.dispose()).toBe("released")
    expect(disconnects).toBe(1)
  } finally {
    await ledger?.close().catch(() => undefined)
    await rm(directory, { recursive: true, force: true })
  }
}, 30_000)

test("legacy receipts without a pending index rebuild once and tolerate 257 committed rows", async () => {
  const directory = await mkdtemp(join(tmpdir(), "ledger-workspace-legacy-index-"))
  let ledger: Opened | undefined
  try {
    await provisionStandaloneWorkspaceLedger(directory)
    ledger = await openStandaloneWorkspaceLedger(directory)
    await ledger.transaction(async tx => {
      for (let index = 0; index < 257; index++) {
        await tx.put("workspace-tool:v1:legacy-committed-" + index, { result: { status: "committed" } })
      }
      await tx.put("workspace-tool:v1:legacy-pending", { result: { status: "unknown" } })
    })
    expect(await ledger.transaction(tx => tx.get(WORKSPACE_LIFECYCLE_PENDING_INDEX_META_KEY))).toBeUndefined()
    const store = storeOf(() => ledger)
    const acquired = await acquireWorkspaceLifecycle(store)
    expect(acquired.state).toBe("active")
    expect(await ledger.transaction(tx => tx.get(WORKSPACE_LIFECYCLE_PENDING_INDEX_META_KEY))).toEqual({ version: 1 })
    expect((await ledger.transaction(tx => tx.list({ prefix: WORKSPACE_LIFECYCLE_PENDING_INDEX_PREFIX }))).size).toBe(1)
    let disconnects = 0
    const handle = bindWorkspaceLifecycle(store, acquired, () => { disconnects++ })
    expect(await handle.dispose()).toBe("draining")
    expect(disconnects).toBe(0)
    await handle.ledger.transaction(tx => tx.put("workspace-tool:v1:legacy-pending", { result: { status: "committed" } }))
    expect(await handle.status()).toBe("released")
    expect(disconnects).toBe(1)
    expect((await ledger.transaction(tx => tx.list({ prefix: WORKSPACE_LIFECYCLE_PENDING_INDEX_PREFIX }))).size).toBe(0)
    expect((await ledger.transaction(tx => tx.list({ prefix: "workspace-tool:v1:", limit: 1000 }))).size).toBe(258)
  } finally {
    await ledger?.close().catch(() => undefined)
    await rm(directory, { recursive: true, force: true })
  }
}, 30_000)

test("exactly 256 pending receipts drain and release after all receipts commit", async () => {
  const directory = await mkdtemp(join(tmpdir(), "ledger-workspace-pending-256-"))
  let ledger: Opened | undefined
  try {
    await provisionStandaloneWorkspaceLedger(directory)
    ledger = await openStandaloneWorkspaceLedger(directory)
    const store = storeOf(() => ledger)
    const acquired = await acquireWorkspaceLifecycle(store)
    let disconnects = 0
    const handle = bindWorkspaceLifecycle(store, acquired, () => { disconnects++ })
    const keys = Array.from({ length: 256 }, (_, index) => "workspace-tool:v1:pending-" + index)
    await handle.ledger.transaction(async tx => {
      for (const key of keys) await tx.put(key, { result: { status: "unknown" } })
    })
    expect((await ledger.transaction(tx => tx.list({ prefix: WORKSPACE_LIFECYCLE_PENDING_INDEX_PREFIX }))).size).toBe(256)
    expect(await handle.dispose()).toBe("draining")
    expect(disconnects).toBe(0)
    await handle.ledger.transaction(async tx => {
      for (const key of keys) await tx.put(key, { result: { status: "committed" } })
    })
    expect(await handle.status()).toBe("released")
    expect(disconnects).toBe(1)
    expect((await ledger.transaction(tx => tx.list({ prefix: WORKSPACE_LIFECYCLE_PENDING_INDEX_PREFIX }))).size).toBe(0)
  } finally {
    await ledger?.close().catch(() => undefined)
    await rm(directory, { recursive: true, force: true })
  }
}, 30_000)

test("257 pending receipts refuse closed without release or disconnect and recover after commit", async () => {
  const directory = await mkdtemp(join(tmpdir(), "ledger-workspace-pending-257-"))
  let ledger: Opened | undefined
  try {
    await provisionStandaloneWorkspaceLedger(directory)
    ledger = await openStandaloneWorkspaceLedger(directory)
    const store = storeOf(() => ledger)
    const acquired = await acquireWorkspaceLifecycle(store)
    let disconnects = 0
    const handle = bindWorkspaceLifecycle(store, acquired, () => { disconnects++ })
    const keys = Array.from({ length: 257 }, (_, index) => "workspace-tool:v1:pending-" + index)
    await handle.ledger.transaction(async tx => {
      for (const key of keys) await tx.put(key, { result: { status: "unknown" } })
    })
    await expect(handle.dispose()).rejects.toThrow(/pending receipts exceed the 256-entry bound/)
    expect(disconnects).toBe(0)
    expect(await handle.status()).toBe("active")
    expect(await handle.effect(async () => "still-active")).toBe("still-active")
    await handle.ledger.transaction(async tx => {
      for (const key of keys) await tx.put(key, { result: { status: "committed" } })
    })
    expect(await handle.dispose()).toBe("released")
    expect(disconnects).toBe(1)
    expect((await ledger.transaction(tx => tx.list({ prefix: WORKSPACE_LIFECYCLE_PENDING_INDEX_PREFIX }))).size).toBe(0)
  } finally {
    await ledger?.close().catch(() => undefined)
    await rm(directory, { recursive: true, force: true })
  }
}, 30_000)

test("draining read-only transactions and repeated dispose are zero-write", async () => {
  const directory = await mkdtemp(join(tmpdir(), "ledger-workspace-draining-writes-"))
  let ledger: Opened | undefined
  try {
    await provisionStandaloneWorkspaceLedger(directory)
    ledger = await openStandaloneWorkspaceLedger(directory)
    const counts: WriteCounts = { puts: [], deletes: [] }
    const store = storeOf(() => ledger, counts)
    const acquired = await acquireWorkspaceLifecycle(store)
    let disconnects = 0
    const handle = bindWorkspaceLifecycle(store, acquired, () => { disconnects++ })
    const [first, second] = ["workspace-tool:v1:p1", "workspace-tool:v1:p2"]
    await handle.ledger.transaction(async tx => {
      await tx.put(first, { result: { status: "unknown" } })
      await tx.put(second, { result: { status: "unknown" } })
    })
    expect(await handle.dispose()).toBe("draining")
    expect(disconnects).toBe(0)
    counts.puts.length = 0
    counts.deletes.length = 0
    const databasePath = join(directory, "workspace-tools.sqlite")
    const drainingDigest = await databaseDigest(databasePath)
    expect(await handle.ledger.transaction(tx => tx.get(first))).toEqual({ result: { status: "unknown" } })
    expect(await handle.status()).toBe("draining")
    expect(counts.puts).toEqual([])
    expect(counts.deletes).toEqual([])
    expect(await databaseDigest(databasePath)).toBe(drainingDigest)
    await handle.ledger.transaction(tx => tx.put(first, { result: { status: "committed" } }))
    expect(counts.puts).toEqual([first])
    expect(counts.deletes).toHaveLength(1)
    expect(await handle.status()).toBe("draining")
    expect(disconnects).toBe(0)
    counts.puts.length = 0
    counts.deletes.length = 0
    expect(await handle.dispose()).toBe("draining")
    expect(counts.puts).toEqual([])
    expect(counts.deletes).toEqual([])
    expect(disconnects).toBe(0)
    counts.puts.length = 0
    counts.deletes.length = 0
    await handle.ledger.transaction(tx => tx.put(second, { result: { status: "committed" } }))
    expect(counts.puts).toEqual([second, WORKSPACE_LIFECYCLE_OWNER_KEY])
    expect(disconnects).toBe(1)
    expect(await handle.status()).toBe("released")
    counts.puts.length = 0
    counts.deletes.length = 0
    expect(await handle.dispose()).toBe("released")
    expect(counts.puts).toEqual([])
    expect(counts.deletes).toEqual([])
  } finally {
    await ledger?.close().catch(() => undefined)
    await rm(directory, { recursive: true, force: true })
  }
}, 30_000)

test("legacy draining owner without metadata keeps read-only transactions zero-write", async () => {
  const directory = await mkdtemp(join(tmpdir(), "ledger-workspace-legacy-draining-"))
  let ledger: Opened | undefined
  try {
    await provisionStandaloneWorkspaceLedger(directory)
    ledger = await openStandaloneWorkspaceLedger(directory)
    const fence = ledger.fence
    const key = "workspace-tool:v1:legacy-pending"
    await ledger.transaction(async tx => {
      await tx.put(WORKSPACE_LIFECYCLE_OWNER_KEY, { generation: fence.generation, ownerNonce: fence.ownerNonce, state: "draining" })
      await tx.put(key, { result: { status: "unknown" } })
    })
    const counts: WriteCounts = { puts: [], deletes: [] }
    let disconnects = 0
    const handle = bindWorkspaceLifecycle(storeOf(() => ledger, counts), fence, () => { disconnects++ })
    const databasePath = join(directory, "workspace-tools.sqlite")
    const before = await databaseDigest(databasePath)
    expect(await handle.status()).toBe("draining")
    expect(await handle.ledger.transaction(tx => tx.get(key))).toEqual({ result: { status: "unknown" } })
    expect(counts.puts).toEqual([])
    expect(counts.deletes).toEqual([])
    expect(await databaseDigest(databasePath)).toBe(before)
    expect(await ledger.transaction(tx => tx.get(WORKSPACE_LIFECYCLE_PENDING_INDEX_META_KEY))).toBeUndefined()
    expect(await handle.dispose()).toBe("draining")
    expect(disconnects).toBe(0)
    expect(await ledger.transaction(tx => tx.get(WORKSPACE_LIFECYCLE_PENDING_INDEX_META_KEY))).toEqual({ version: 1 })
    await handle.ledger.transaction(tx => tx.put(key, { result: { status: "committed" } }))
    expect(await handle.status()).toBe("released")
    expect(disconnects).toBe(1)
  } finally {
    await ledger?.close().catch(() => undefined)
    await rm(directory, { recursive: true, force: true })
  }
}, 30_000)

test("legacy rebuild refuses 1,001 receipts with full rollback and accepts exactly 1,000", async () => {
  const directory = await mkdtemp(join(tmpdir(), "ledger-workspace-legacy-bound-"))
  let ledger: Opened | undefined
  try {
    await provisionStandaloneWorkspaceLedger(directory)
    ledger = await openStandaloneWorkspaceLedger(directory)
    await ledger.transaction(async tx => {
      for (let index = 0; index < 1001; index++) {
        await tx.put("workspace-tool:v1:too-many-" + index, { result: { status: "committed" } })
      }
    })
    const store = storeOf(() => ledger)
    await expect(acquireWorkspaceLifecycle(store)).rejects.toThrow(/legacy receipt scan bound/)
    expect(await ledger.transaction(tx => tx.get(WORKSPACE_LIFECYCLE_OWNER_KEY))).toBeUndefined()
    expect(await ledger.transaction(tx => tx.get(WORKSPACE_LIFECYCLE_PENDING_INDEX_META_KEY))).toBeUndefined()
    expect((await ledger.transaction(tx => tx.list({ prefix: WORKSPACE_LIFECYCLE_PENDING_INDEX_PREFIX }))).size).toBe(0)
    expect(await ledger.transaction(tx => tx.get("workspace-tool:v1:too-many-0"))).toEqual({ result: { status: "committed" } })
    expect(await ledger.transaction(tx => tx.get("workspace-tool:v1:too-many-1000"))).toEqual({ result: { status: "committed" } })
  } finally {
    await ledger?.close().catch(() => undefined)
    await rm(directory, { recursive: true, force: true })
  }
  const exactDirectory = await mkdtemp(join(tmpdir(), "ledger-workspace-legacy-1000-"))
  let exactLedger: Opened | undefined
  try {
    await provisionStandaloneWorkspaceLedger(exactDirectory)
    exactLedger = await openStandaloneWorkspaceLedger(exactDirectory)
    const pendingKey = "workspace-tool:v1:legacy-1000-pending"
    await exactLedger.transaction(async tx => {
      for (let index = 0; index < 999; index++) {
        await tx.put("workspace-tool:v1:legacy-1000-" + index, { result: { status: "committed" } })
      }
      await tx.put(pendingKey, { result: { status: "unknown" } })
    })
    const store = storeOf(() => exactLedger)
    const acquired = await acquireWorkspaceLifecycle(store)
    expect(acquired.state).toBe("active")
    expect(await exactLedger.transaction(tx => tx.get(WORKSPACE_LIFECYCLE_PENDING_INDEX_META_KEY))).toEqual({ version: 1 })
    expect((await exactLedger.transaction(tx => tx.list({ prefix: WORKSPACE_LIFECYCLE_PENDING_INDEX_PREFIX }))).size).toBe(1)
    let disconnects = 0
    const handle = bindWorkspaceLifecycle(store, acquired, () => { disconnects++ })
    expect(await handle.dispose()).toBe("draining")
    expect(disconnects).toBe(0)
    await handle.ledger.transaction(tx => tx.put(pendingKey, { result: { status: "committed" } }))
    expect(await handle.status()).toBe("released")
    expect(disconnects).toBe(1)
  } finally {
    await exactLedger?.close().catch(() => undefined)
    await rm(exactDirectory, { recursive: true, force: true })
  }
}, 45_000)

test("failed receipt transactions roll back receipt and pending index writes", async () => {
  const directory = await mkdtemp(join(tmpdir(), "ledger-workspace-receipt-rollback-"))
  let ledger: Opened | undefined
  try {
    await provisionStandaloneWorkspaceLedger(directory)
    ledger = await openStandaloneWorkspaceLedger(directory)
    const store = storeOf(() => ledger)
    const acquired = await acquireWorkspaceLifecycle(store)
    let disconnects = 0
    const handle = bindWorkspaceLifecycle(store, acquired, () => { disconnects++ })
    const longKey = "workspace-tool:v1:" + "x".repeat(4060)
    await expect(handle.ledger.transaction(tx => tx.put(longKey, { result: { status: "unknown" } })))
      .rejects.toThrow(/receipt key exceeds the index bound/)
    expect(await handle.ledger.transaction(tx => tx.get(longKey))).toBeUndefined()
    expect((await ledger.transaction(tx => tx.list({ prefix: WORKSPACE_LIFECYCLE_PENDING_INDEX_PREFIX }))).size).toBe(0)
    const throwKey = "workspace-tool:v1:throw-after-put"
    await expect(handle.ledger.transaction(async tx => {
      await tx.put(throwKey, { result: { status: "unknown" } })
      throw new Error("injected callback failure")
    })).rejects.toThrow("injected callback failure")
    expect(await handle.ledger.transaction(tx => tx.get(throwKey))).toBeUndefined()
    expect((await ledger.transaction(tx => tx.list({ prefix: WORKSPACE_LIFECYCLE_PENDING_INDEX_PREFIX }))).size).toBe(0)
    expect(await handle.status()).toBe("active")
    expect(await handle.dispose()).toBe("released")
    expect(disconnects).toBe(1)
  } finally {
    await ledger?.close().catch(() => undefined)
    await rm(directory, { recursive: true, force: true })
  }
}, 30_000)

test("drain prunes stale pending index entries and releases once", async () => {
  const directory = await mkdtemp(join(tmpdir(), "ledger-workspace-stale-index-"))
  let ledger: Opened | undefined
  try {
    await provisionStandaloneWorkspaceLedger(directory)
    ledger = await openStandaloneWorkspaceLedger(directory)
    const store = storeOf(() => ledger)
    const acquired = await acquireWorkspaceLifecycle(store)
    let disconnects = 0
    const handle = bindWorkspaceLifecycle(store, acquired, () => { disconnects++ })
    const key = "workspace-tool:v1:stale"
    await handle.ledger.transaction(tx => tx.put(key, { result: { status: "unknown" } }))
    await ledger.transaction(tx => tx.delete(key))
    expect((await ledger.transaction(tx => tx.list({ prefix: WORKSPACE_LIFECYCLE_PENDING_INDEX_PREFIX }))).size).toBe(1)
    expect(await handle.dispose()).toBe("released")
    expect(disconnects).toBe(1)
    expect((await ledger.transaction(tx => tx.list({ prefix: WORKSPACE_LIFECYCLE_PENDING_INDEX_PREFIX }))).size).toBe(0)
  } finally {
    await ledger?.close().catch(() => undefined)
    await rm(directory, { recursive: true, force: true })
  }
}, 30_000)
