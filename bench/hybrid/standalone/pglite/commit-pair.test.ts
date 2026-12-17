import { expect, test } from "bun:test"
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

const scope = "conversation-one"
const other = "conversation-two"
const original = pair(1)
const replacement = pair(2)
type Transition = {
  expected: number
  value: ReturnType<typeof pair>
  rejectCommit: boolean
  beforeCommit(): Promise<void>
}
type State = { key: string; receipt: string; state: string }
type Snapshot = { generation: number; state: State | null; wake: string | null }

function stateOf({ key, receipt, state }: ReturnType<typeof pair>): State {
  return { key, receipt, state }
}

type Trial = {
  kv: ScopedKV
  read(scopeID: string): Promise<Snapshot>
  rotate(): Promise<void>
  attempt(input: Transition): Promise<{ state: State; wake: string }>
  close(): Promise<void>
}

function checkOwner(actual: unknown, expected: number) {
  if (actual !== expected) throw new Error("stale generation")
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
    await db.exec(`
      CREATE TABLE owners(scope text PRIMARY KEY, generation int NOT NULL);
      CREATE TABLE kv(scope text REFERENCES owners, key text, value jsonb NOT NULL, PRIMARY KEY(scope,key));
      CREATE TABLE states(scope text PRIMARY KEY REFERENCES owners, state jsonb NOT NULL);
      CREATE TABLE wakes(scope text PRIMARY KEY REFERENCES owners, wake text NOT NULL);
      CREATE TABLE fault(scope text REFERENCES owners DEFERRABLE INITIALLY DEFERRED)`)
    await db.query("INSERT INTO owners VALUES ($1,1), ($2,9)", [scope, other])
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
    attempt({ expected, value, rejectCommit, beforeCommit }) {
      return db.transaction(async tx => {
        const owner = await tx.query<{ generation: number }>("SELECT generation FROM owners WHERE scope=$1 FOR UPDATE", [scope])
        checkOwner(owner.rows[0].generation, expected)
        await tx.query("INSERT INTO states VALUES ($1,$2) ON CONFLICT(scope) DO UPDATE SET state=excluded.state", [scope, JSON.stringify(stateOf(value))])
        await tx.query("INSERT INTO wakes VALUES ($1,$2) ON CONFLICT(scope) DO UPDATE SET wake=excluded.wake", [scope, value.wake])
        if (rejectCommit) await tx.exec("INSERT INTO fault VALUES ('absent')")
        const { rows } = await tx.query<{ state: State; wake: string }>(
          "SELECT state, wake FROM states JOIN wakes USING(scope) WHERE scope=$1", [scope])
        expect(rows).toEqual([{ state: stateOf(value), wake: value.wake }])
        await beforeCommit()
        return rows[0]
      })
    },
    close: () => db.close(),
  }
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
      const expected = (generation: number, committed: boolean) => ({
        generation, state: committed ? stateOf(original) : null, wake: committed ? original.wake : null,
      })
      const reopen = async (generation: number, committed: boolean) => {
        await db?.close()
        db = await open(root, false)
        expect(await db.read(scope)).toEqual(expected(generation, committed))
        expect(await db.read(other)).toEqual(expected(9, false))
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
        db = await reopen(1, !rejectCommit)
      }
      const delayed = {
        expected: 1, value: replacement, rejectCommit: false,
        async beforeCommit() { throw new Error("stale writes reached barrier") },
      }
      await db.rotate()
      await expect(submit(db, delayed)).rejects.toThrow("stale generation")
      await reopen(2, true)
      expect(receipts).toEqual([original.receipt])
      expect(dispatches).toEqual([original.wake])
    } finally {
      await db?.close()
      await rm(root, { recursive: true, force: true })
    }
  }, 30_000)
}
