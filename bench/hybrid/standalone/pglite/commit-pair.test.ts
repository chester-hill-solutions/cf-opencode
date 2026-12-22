import "./owner.test"
import { memoryServices } from "../../../../src/conversation/memory-port"
import { legacyMemoryStore, serializeLegacyMemory } from "../../../../tests/fixtures/legacy-memory"
import { importSerializedLegacyMemoryInTransaction, LEGACY_MEMORY_IMPORT_KEY, MEMORY_KEY, memoryRoute } from "../../../../src/memory"
import { toRequest } from "../../../../scripts/standalone-settings-authority"
import { exerciseNotePolicy, exerciseNoteTransactions } from "../../../../tests/fixtures/memory-transactions"
import { deferForeignKeyFailure, attemptPair, checkOwner, initializePair, other, scope, stateOf, type Snapshot, type State, type Transition } from "./pair-store"
import { expect, test } from "bun:test"
import { isDeepStrictEqual } from "node:util"
import { fixtureIn, privateDirectory, SOURCE_DIGEST, sourceRows } from "../../../../tests/standalone-ledger-migration-fixture"
import { readLegacyFixture } from "../../../../scripts/standalone-ledger-migration"
import { Database } from "bun:sqlite"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { PGlite } from "@electric-sql/pglite"
import { mutateConversation } from "../../../../src/conversation/mutation"
import {
  openStandaloneConversationStorage,
  provisionStandaloneConversationStorage,
} from "../../../../scripts/standalone-conversation-storage"
import { exercise, postgresKV, verifyReopened, type ScopedKV } from "./scoped-kv"
import { pair } from "./snapshot/store"

const original = pair(1)
const replacement = pair(2)
type Trial = {
  kv: ScopedKV
  read(scopeID: string): Promise<Snapshot>
  rotate(): Promise<void>
  attempt(input: Transition): Promise<{ state: State; wake: string }>
  close(): Promise<void>
}

async function sqlite(root: string, initialize: boolean): Promise<Trial> {
  if (initialize) await provisionStandaloneConversationStorage(root)
  const opened = await openStandaloneConversationStorage(root, scope)
  const sibling = await openStandaloneConversationStorage(root, other)
  if (initialize) {
    await opened.storage.put("generation", 1)
    await sibling.storage.put("generation", 9)
  }
  const kv: ScopedKV = (id, run) => (id === scope ? opened : sibling).transaction(run)
  return {
    kv,
    read(id) {
      return kv(id, async tx => ({
        generation: await tx.get<number>("generation") ?? -1,
        state: await tx.get<State>("state") ?? null,
        wake: await tx.get<string>("wake") ?? null,
      }))
    },
    rotate: () => opened.storage.put("generation", 2),
    async attempt({ expected, value, rejectCommit, beforeCommit }) {
      // DELETE journal: a shared reader permits both writes but blocks COMMIT's exclusive lock.
      const reader = rejectCommit ? new Database(join(root, "workspace-tools.sqlite"), { readonly: true }) : null
      try {
        return await mutateConversation({
          storage: { ...opened.storage, transaction: opened.transaction },
          jobs: tx => tx,
        }, async ({ storage, jobs }) => {
          checkOwner(await storage.get("generation"), expected)
          await storage.put("state", stateOf(value))
          await jobs.put("wake", value.wake)
          const state = await storage.get<State>("state")
          const wake = await jobs.get<string>("wake")
          if (!state || !wake) throw new Error("missing staged pair")
          expect(state).toEqual(stateOf(value))
          expect(wake).toBe(value.wake)
          reader?.exec("BEGIN; SELECT * FROM kv")
          await beforeCommit()
          return { state, wake }
        })
      } finally { reader?.close() }
    },
    async close() { await sibling.close(); await opened.close() },
  }
}

// Fixed SQL for this synthetic transition only; never expose a PGlite storage adapter.
async function postgres(root: string, initialize: boolean): Promise<Trial> {
  const db = await PGlite.create(join(root, "db"), { relaxedDurability: false })
  if (initialize) {
    await initializePair(db)
  }
  return {
    kv: (id, run) => db.transaction(tx => run(postgresKV(tx, id))),
    async read(id) {
      const result = await db.query<Snapshot>(`
        SELECT generation, state, wake FROM owners
        LEFT JOIN states USING(scope) LEFT JOIN wakes USING(scope) WHERE scope=$1`, [id])
      return result.rows[0]
    },
    async rotate() { await db.query("UPDATE owners SET generation=2 WHERE scope=$1", [scope]) },
    attempt(input) {
      return attemptPair(db, input)
    },
    close: () => db.close(),
  }
}

// The fixture owns the entire request transaction. No PGlite writer is exposed to the host.
function notes(kv: ScopedKV, id: string) {
  return memoryServices(() => ({
    fetch: (input, init) => kv(id, tx => memoryRoute(tx, toRequest(input, init))),
  }))
}

for (const [name, open, failure] of [
  ["SQLite", sqlite, "SQLITE_BUSY"],
  ["PGlite", postgres, "23503"],
] as const) {
  test(`${name}: scoped KV parity through rollback and reopen`, async () => {
    const root = await mkdtemp(join(tmpdir(), "port-kv-"))
    try {
      const db = await open(root, true)
      try { await exercise(db.kv, scope, other) } finally { await db.close() }
      const reopened = await open(root, false)
      try { await verifyReopened(reopened.kv, scope, other) } finally { await reopened.close() }
    } finally { await rm(root, { recursive: true, force: true }) }
  }, 30_000)

  test(`${name}: legacy notes and their replay marker commit together across reopen`, async () => {
    const root = await mkdtemp(join(tmpdir(), "port-import-"))
    const target = { tenantID: "north", agentID: "one" }
    const source = serializeLegacyMemory()
    const apply = (kv: ScopedKV) => kv(scope, tx => importSerializedLegacyMemoryInTransaction(tx, source, target))
    let db: Trial | undefined
    try {
      db = await open(root, true)
      await expect(db.kv(scope, async tx => {
        await importSerializedLegacyMemoryInTransaction(tx, source, target)
        throw new Error("rollback both writes")
      })).rejects.toThrow("rollback both writes")
      await db.kv(scope, async tx => {
        expect(await tx.get(MEMORY_KEY)).toBeUndefined()
        expect(await tx.get(LEGACY_MEMORY_IMPORT_KEY)).toBeUndefined()
      })
      expect(await apply(db.kv)).toEqual({ kind: "imported", entries: 2 })
      const memory = notes(db.kv, scope)
      const { team, users } = legacyMemoryStore
      expect(await memory.context("ULEGACY1")).toEqual({ team, user: users.ULEGACY1 })
      expect(await memory.context("UOTHER")).toEqual({ team, user: [] })
      expect(await notes(db.kv, other).context("ULEGACY1")).toEqual({ team: [], user: [] })
      const entry = users.ULEGACY1?.[0]
      if (!entry) throw new Error("Expected private legacy note")
      expect(await memory.forget({ scope: "user", index: 1, expectedId: entry.id }, "ULEGACY1"))
        .toEqual({ ok: true, entry })
      await db.close()
      db = undefined
      db = await open(root, false)
      expect(await apply(db.kv)).toEqual({ kind: "already_imported", entries: 2 })
      expect(await notes(db.kv, scope).context("ULEGACY1")).toEqual({ team, user: [] })
    } finally {
      await db?.close()
      await rm(root, { recursive: true, force: true })
    }
  }, 30_000)

  test(`${name}: cold note commands retain scoped IDs, bounds and deletion across reopen`, async () => {
    const root = await mkdtemp(join(tmpdir(), "port-notes-"))
    let db: Trial | undefined
    try {
      db = await open(root, true)
      const retained = await exerciseNoteTransactions(notes(db.kv, scope))
      const sibling = notes(db.kv, other)
      expect(await sibling.context("U1")).toEqual({ team: [], user: [] })
      await exerciseNotePolicy(sibling)
      await db.close()
      db = undefined
      db = await open(root, false)
      expect(await notes(db.kv, scope).context("U1")).toEqual(retained)
      expect((await notes(db.kv, other).context("U1")).user).toMatchObject([{ text: "Purple ink" }])
    } finally {
      await db?.close()
      await rm(root, { recursive: true, force: true })
    }
  }, 30_000)

  test(`${name}: only a committed, current-generation pair reaches the observer`, async () => {
    const root = await mkdtemp(join(tmpdir(), "port-pair-"))
    const receipts: string[] = []
    const dispatches: string[] = []
    let db: Trial | undefined
    try {
      db = await open(root, true)
      const submit = (current: Trial, input: Transition) => current.attempt(input).then(result => {
        receipts.push(result.state.receipt)
        dispatches.push(result.wake)
        return result
      })
      const expected = (generation: number, committed?: typeof original) => ({
        generation, state: committed ? stateOf(committed) : null, wake: committed?.wake ?? null,
      })
      const reopen = async (generation: number, committed?: typeof original) => {
        await db?.close()
        db = await open(root, false)
        expect(await db.read(scope)).toEqual(expected(generation, committed))
        expect(await db.read(other)).toEqual(expected(9))
        return db
      }
      for (const rejectCommit of [true, false]) {
        const held = Promise.withResolvers<void>()
        const release = Promise.withResolvers<void>()
        let released = false
        const pending = submit(db, {
          expected: 1, value: original, rejectCommit,
          async beforeCommit() { held.resolve(); await release.promise; released = true },
        })
        try {
          await Promise.race([held.promise, pending.then(() => { throw new Error("missed barrier") })])
          await Bun.sleep(0)
          expect(receipts).toEqual([])
          expect(dispatches).toEqual([])
        } finally { release.resolve() }
        if (rejectCommit) {
          await expect(pending).rejects.toMatchObject({ code: failure })
          expect(released).toBe(true)
          expect(receipts).toEqual([])
          expect(dispatches).toEqual([])
        } else {
          expect(await pending).toEqual({ state: stateOf(original), wake: original.wake })
        }
        db = await reopen(1, rejectCommit ? undefined : original)
      }
      const delayed = {
        expected: 1, value: replacement, rejectCommit: false,
        async beforeCommit() { throw new Error("stale writes reached barrier") },
      }
      await db.rotate()
      await expect(submit(db, delayed)).rejects.toThrow("stale generation")
      const successor = await reopen(2, original)
      await expect(submit(successor, delayed)).rejects.toThrow("stale generation")
      expect(receipts).toEqual([original.receipt])
      expect(dispatches).toEqual([original.wake])
      const current = await reopen(2, original)
      await submit(current, { expected: 2, value: replacement, rejectCommit: false, async beforeCommit() {} })
      await expect(submit(current, { ...delayed, value: original })).rejects.toThrow("stale generation")
      await reopen(2, replacement)
      expect(receipts).toEqual([original.receipt, replacement.receipt])
      expect(dispatches).toEqual([original.wake, replacement.wake])
    } finally {
      await db?.close()
      await rm(root, { recursive: true, force: true })
    }
  }, 30_000)
}

// A single pinned, disposable v1 source. No operator path or live adapter.
test("legacy SQLite v1 fixture: atomic PGlite copy, rollback, cold replay and divergence refusal", async () => {
  const root = await privateDirectory()
  const path = join(root, "db")
  const expected = new Map(sourceRows.map(([key, value]) => [key, JSON.parse(value) as unknown] as const))
  const marker = "fixture-import-v1"
  try {
    const source = await fixtureIn(root, "source", sourceRows)
    const changed = await fixtureIn(root, "changed", sourceRows.slice(1))
    const copy = async (db: PGlite, input: string, rejectCommit = false) => {
      const { rows, digest } = await readLegacyFixture(input, 1, path)
      if (digest !== SOURCE_DIGEST) throw Error("Unexpected fixture digest")
      return db.transaction(async tx => {
        const owner = await tx.query<{ generation: number }>("SELECT generation FROM owners WHERE scope=$1 FOR UPDATE", [scope])
        checkOwner(owner.rows[0]?.generation, 1)
        const kv = postgresKV(tx, scope)
        const current = await kv.list()
        if (current.size) {
          if (!isDeepStrictEqual(current, new Map([...expected, [marker, digest]]))) throw Error("Destination differs")
          return "replayed"
        }
        for (const { key, value } of rows) await kv.put(key, JSON.parse(value))
        await kv.put(marker, digest)
        if (rejectCommit) await deferForeignKeyFailure(tx)
        return "copied"
      })
    }
    const db = await PGlite.create(path, { relaxedDurability: false })
    try {
      await initializePair(db)
      await expect(readLegacyFixture(source, 2, path)).rejects.toThrow("unsupported")
      await expect(copy(db, changed)).rejects.toThrow("Unexpected fixture digest")
      await expect(copy(db, source, true)).rejects.toMatchObject({ code: "23503" })
    } finally { await db.close() }
    const reopened = await PGlite.create(path, { relaxedDurability: false })
    try {
      expect((await reopened.query("SELECT * FROM kv")).rows).toEqual([])
      expect(await copy(reopened, source)).toBe("copied")
    } finally { await reopened.close() }
    const recovered = await PGlite.create(path, { relaxedDurability: false })
    try {
      expect(await copy(recovered, source)).toBe("replayed")
      await recovered.transaction(async tx => {
        expect((await postgresKV(tx, other).list()).size).toBe(0)
        await postgresKV(tx, scope).delete("wake")
      })
      await expect(copy(recovered, source)).rejects.toThrow("Destination differs")
      expect(await recovered.transaction(tx => postgresKV(tx, scope).get("wake"))).toBeUndefined()
    } finally { await recovered.close() }
  } finally { await rm(root, { recursive: true, force: true }) }
}, 30_000)
