import { expect, test } from "bun:test"
import { mkdtempSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs"
import { PGlite } from "@electric-sql/pglite"
import { start } from "./journal/contender"
import { admission, locked, migrate, withVerifiedFixture } from "./owner"
import { other, scope, stateOf, type Snapshot } from "./pair-store"
import { pair } from "./snapshot/store"

const script = import.meta.dir + "/owner.ts"

test("PGlite refuses aliased revisions and incomplete v2 schemas before callbacks or migration no-op", async () => {
  async function rejected(schema: string) {
    const db = new PGlite()
    try {
      await db.exec("CREATE TABLE fixture(marker text PRIMARY KEY); INSERT INTO fixture VALUES ('fixture')")
      await db.exec("CREATE TABLE owners(scope text PRIMARY KEY, generation int NOT NULL)")
      await db.exec("INSERT INTO owners VALUES ('conversation-one',1)")
      await db.exec(schema)
      let entered = false
      await expect(withVerifiedFixture(db, "fixture", async () => { entered = true })).rejects.toThrow("Unsupported schema")
      expect(entered).toBe(false)
      await expect(migrate(db)).rejects.toThrow("Unsupported schema")
    } finally { await db.close() }
  }

  await rejected("CREATE TABLE revisions(version int PRIMARY KEY); INSERT INTO revisions VALUES (1),(2)")
  await rejected(
    "CREATE TABLE revisions(version int PRIMARY KEY); INSERT INTO revisions VALUES (1),(2); CREATE TABLE migrated(wrong text NOT NULL)",
  )
  await rejected("CREATE TABLE revisions(version text PRIMARY KEY); INSERT INTO revisions VALUES ('1,2')")

  const db = new PGlite()
  try {
    await db.exec(`
      CREATE TABLE fixture(marker text PRIMARY KEY); INSERT INTO fixture VALUES ('fixture');
      CREATE TABLE owners(scope text PRIMARY KEY, generation int NOT NULL);
      INSERT INTO owners VALUES ('conversation-one',1);
      CREATE TABLE revisions(version int PRIMARY KEY); INSERT INTO revisions VALUES (1)`)
    expect(await migrate(db)).toBe(true)
    expect(await withVerifiedFixture(db, "fixture", migrate)).toBe(false)
    await db.exec("DELETE FROM migrated")
    await expect(withVerifiedFixture(db, "fixture", migrate)).rejects.toThrow("Unsupported schema")
    await db.exec("INSERT INTO migrated VALUES ('conversation-one'); ALTER TABLE migrated DROP CONSTRAINT migrated_scope_fkey")
    await expect(withVerifiedFixture(db, "fixture", migrate)).rejects.toThrow("Unsupported schema")
    await expect(migrate(db)).rejects.toThrow("Unsupported schema")
  } finally { await db.close() }
}, 30_000)

async function race(root: string, marker: string) {
  const candidates = [start(root, "race", script), start(root, "race", script)]
  try {
    for (const child of candidates) expect(await child.next()).toEqual({ ready: true })
    writeFileSync(root + "/go", "", { flag: "wx", mode: 0o600 })
    const outcomes = await Promise.all(candidates.map(child => child.next()))
    const winner = outcomes.findIndex(event => event.generation === 1)
    expect(winner).toBeGreaterThanOrEqual(0)
    expect(outcomes[1 - winner]).toEqual({ busy: true })
    await candidates[1 - winner].refused()
    const pid = outcomes[winner].pid
    expect(pid).toBeGreaterThan(0)
    const value = pair(pid)
    expect(outcomes[winner]).toEqual({ pid, generation: 1, state: stateOf(value), wake: value.wake })
    await expect(locked(root, marker, false, async () => {})).rejects.toThrow("Controller busy")
    expect(await candidates[winner].stop()).toBe("SIGKILL")
    return { value, generation: Number(outcomes[winner].generation) }
  } finally {
    await Promise.all(candidates.map(child => child.stop()))
  }
}

async function interrupt(root: string) {
  const child = start(root, "migrate", script)
  try {
    expect(await child.next()).toEqual({ staged: true })
    expect(await child.stop()).toBe("SIGKILL")
  } finally { await child.stop() }
}

async function verifyPair(db: PGlite, generation: number, value: ReturnType<typeof pair>) {
  const { rows } = await db.query<Snapshot>(`
    SELECT generation,state,wake FROM owners
    FULL JOIN states USING(scope) FULL JOIN wakes USING(scope) ORDER BY scope`)
  expect(rows).toEqual([
    { generation, state: stateOf(value), wake: value.wake },
    { generation: 9, state: null, wake: null },
  ])
}

async function expectOverload(call: Promise<unknown>) {
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("Blocked behind transaction")), 1000)
  })
  try {
    await expect(Promise.race([call, timeout])).rejects.toThrow("Owner overloaded")
  } finally { clearTimeout(timer) }
}

async function recover(db: PGlite, original: Awaited<ReturnType<typeof race>>) {
  await verifyPair(db, original.generation, original.value)
  expect((await db.query("SELECT version, to_regclass('migrated') AS relation FROM revisions")).rows)
    .toEqual([{ version: 1, relation: null }])
  expect(await migrate(db)).toBe(true)
  const { rows } = await db.query<{ generation: number }>(
    "UPDATE owners SET generation=generation+1 WHERE scope=$1 RETURNING generation", [scope])
  expect(rows).toEqual([{ generation: 2 }])
  const submit = admission(db)
  const delayed = {
    expected: original.generation, value: pair(-1), rejectCommit: false,
    async beforeCommit() { throw new Error("Entered obsolete transition") },
  }
  await expect(submit(delayed)).rejects.toThrow("stale generation")
  await verifyPair(db, 2, original.value)

  const excess = { ...delayed, expected: 2 }
  let entered!: () => void
  const held = new Promise<void>(resolve => { entered = resolve })
  let release!: () => void
  const barrier = new Promise<void>(resolve => { release = resolve })
  const pending = submit({
    expected: 2, value: pair(-2), rejectCommit: false,
    async beforeCommit() {
      entered()
      await expectOverload(submit(excess))
      await barrier
    },
  })
  try {
    await Promise.race([held, pending])
    const start = performance.now()
    await expectOverload(submit(excess))
    expect(performance.now() - start).toBeLessThan(1000)
  } finally {
    release()
    await pending
  }
}

test.skipIf(process.platform !== "linux")("PGlite: one writer, interrupted upgrade and current-owner fencing", async () => {
  const root = mkdtempSync("/tmp/port-journal-")
  const marker = crypto.randomUUID()
  try {
    writeFileSync(root + "/marker", marker, { flag: "wx", mode: 0o600 })
    symlinkSync(root, root + "/db")
    await expect(locked(root, marker, false, async () => {})).rejects.toThrow("Wrong database path")
    unlinkSync(root + "/db")
    const original = await race(root, marker)
    await interrupt(root)
    await locked(root, marker, false, db => recover(db, original))
    // A valid cluster in another private root still has a regular PG_VERSION.
    const wrong = mkdtempSync("/tmp/port-journal-")
    const foreign = crypto.randomUUID()
    try {
      writeFileSync(wrong + "/marker", foreign, { flag: "wx", mode: 0o600 })
      renameSync(root + "/db", wrong + "/db")
      await expect(locked(wrong, foreign, false, async () => {
        throw new Error("Admitted a misplaced cluster")
      })).rejects.toThrow("Wrong fixture")
      renameSync(wrong + "/db", root + "/db")
    } finally { rmSync(wrong, { recursive: true, force: true }) }
    await locked(root, marker, false, async db => {
      await verifyPair(db, 2, pair(-2))
      expect(await migrate(db)).toBe(false)
      expect((await db.query("SELECT scope FROM migrated ORDER BY scope")).rows).toEqual([{ scope }, { scope: other }])
      await db.exec("INSERT INTO revisions VALUES (3)")
      await expect(migrate(db)).rejects.toThrow("Unsupported schema")
      await verifyPair(db, 2, pair(-2))
    })
    await expect(locked(root, marker, false, async () => {
      throw new Error("Admitted an incompatible schema")
    })).rejects.toThrow("Unsupported schema")
  } finally { rmSync(root, { recursive: true, force: true }) }
}, 90_000)

test.skipIf(process.platform !== "linux")("PGlite: committed migration survives unacknowledged owner loss once", async () => {
  const root = mkdtempSync("/tmp/port-journal-")
  const marker = crypto.randomUUID()
  writeFileSync(root + "/marker", marker, { flag: "wx", mode: 0o600 })
  const child = start(root, "migrate-committed", script)
  try {
    expect(await child.next()).toEqual({ committed: true, pid: expect.any(Number) })
    expect(await child.stop()).toBe("SIGKILL")

    // The successor verifies revision 2 and its backfilled rows without replay.
    const verifyCommittedMigration = async (db: PGlite) => {
      expect((await db.query("SELECT version FROM revisions ORDER BY version")).rows)
        .toEqual([{ version: 1 }, { version: 2 }])
      expect((await db.query("SELECT scope FROM migrated ORDER BY scope")).rows)
        .toEqual([{ scope }, { scope: other }])
      expect(await migrate(db)).toBe(false)
    }
    await locked(root, marker, false, verifyCommittedMigration)
    await locked(root, marker, false, verifyCommittedMigration)
  } finally {
    await child.stop()
    rmSync(root, { recursive: true, force: true })
  }
}, 90_000)

test.skipIf(process.platform !== "linux")("PGlite: reconcile a committed but unacknowledged receipt and wake after owner loss", async () => {
  const root = mkdtempSync("/tmp/port-journal-")
  const marker = crypto.randomUUID()
  writeFileSync(root + "/marker", marker, { flag: "wx", mode: 0o600 })
  const child = start(root, "ambiguous", script)
  try {
    expect(await child.next()).toEqual({ ready: true })
    writeFileSync(root + "/go", "", { flag: "wx", mode: 0o600 })
    const committed = await child.next()
    expect(committed).toEqual({ committed: true, pid: expect.any(Number) })
    expect(await child.stop()).toBe("SIGKILL")

    // The successor discovers the missed wake from storage alone. Reopening
    // again must yield the same one pair, including the untouched peer scope.
    const expected = pair(Number(committed.pid))
    await locked(root, marker, false, db => verifyPair(db, 1, expected))
    await locked(root, marker, false, db => verifyPair(db, 1, expected))
  } finally {
    await child.stop()
    rmSync(root, { recursive: true, force: true })
  }
}, 90_000)
