import { existsSync, lstatSync, readFileSync, writeSync } from "node:fs"
import { join } from "node:path"
import { PGlite, type Transaction } from "@electric-sql/pglite"
import { acquire } from "./journal/controller"
import { attemptPair, initializePair, scope, type Transition } from "./pair-store"
import { pair } from "./snapshot/store"

// Only the race winner can bootstrap an empty fixture. Never silently
// initialize on a recovery path or follow a substituted database symlink.
export async function locked<T>(root: string, marker: string, bootstrap: boolean, run: (db: PGlite) => Promise<T>) {
  const lock = acquire(root)
  try {
    if (!marker || readFileSync(join(root, "marker"), "utf8") !== marker) throw new Error("Wrong fixture")
    const path = join(root, "db")
    const valid = bootstrap ? !existsSync(path) :
      lstatSync(path).isDirectory() && lstatSync(join(path, "PG_VERSION")).isFile()
    if (!valid) throw new Error("Wrong database path")
    lock.check()
    const db = await PGlite.create(path, { relaxedDurability: false })
    try {
      if (bootstrap) {
        await db.exec("CREATE TABLE fixture(marker text PRIMARY KEY)")
        await db.query("INSERT INTO fixture VALUES ($1)", [marker])
      } else {
        await verifyFixture(db, marker)
      }
      return await run(db)
    } finally { await db.close() }
  } finally {
    lock.release()
  }
}

async function verifyFixture(db: PGlite, marker: string) {
  const { rows } = await db.query<{ marker: string }>("SELECT marker FROM fixture")
  if (rows.length !== 1 || rows[0]?.marker !== marker) throw new Error("Wrong fixture")
  await revision(db)
}

async function revision(db: PGlite | Transaction) {
  const { rows } = await db.query<{ version: number }>("SELECT version FROM revisions ORDER BY version")
  const versions = rows.map(row => row.version).join(",")
  if (versions === "1,2") return 2
  if (versions === "1") return 1
  throw new Error("Unsupported schema")
}

export async function migrate(db: PGlite, staged?: () => void) {
  return db.transaction(async tx => {
    if (await revision(tx) === 2) return false
    await tx.exec(`
      CREATE TABLE migrated(scope text PRIMARY KEY REFERENCES owners);
      INSERT INTO migrated SELECT scope FROM owners;
      INSERT INTO revisions VALUES (2)`)
    staged?.()
    return true
  })
}

// No waiting slots: even re-entry while holding PGlite's single connection
// must reject rather than wait for itself.
export function admission(db: PGlite) {
  let active = false
  return async (input: Transition) => {
    if (active) throw new Error("Owner overloaded")
    active = true
    try { return await attemptPair(db, input) } finally { active = false }
  }
}

function emit(event: unknown) {
  writeSync(1, JSON.stringify(event) + "\n")
}

function pause(event: unknown): never {
  emit(event)
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 30_000)
  throw new Error("Observer did not terminate the owner")
}

async function child() {
  const stage = process.argv[2]
  const marker = process.env.JOURNAL_MARKER ?? ""
  if (stage === "race") {
    emit({ ready: true })
    const deadline = performance.now() + 10_000
    while (!existsSync("go")) {
      if (performance.now() >= deadline) process.exit(2)
      await Bun.sleep(1)
    }
  } else if (stage !== "migrate") process.exit(2)

  await locked(process.cwd(), marker, stage === "race", async db => {
    if (stage === "migrate") {
      await migrate(db, () => pause({ staged: true }))
      throw new Error("Expected a pending migration")
    }
    await initializePair(db)
    await db.exec("CREATE TABLE revisions(version int PRIMARY KEY); INSERT INTO revisions VALUES (1)")
    const { rows: [{ generation }] } = await db.query<{ generation: number }>(
      "SELECT generation FROM owners WHERE scope=$1", [scope])
    const result = await admission(db)({
      expected: generation, value: pair(process.pid), rejectCommit: false, async beforeCommit() {},
    })
    pause({ pid: process.pid, generation, ...result })
  })
}

if (import.meta.main) {
  await child().catch(error => {
    if (!(error instanceof Error && error.message.startsWith("Controller busy."))) throw error
    emit({ busy: true })
    process.exit(1)
  })
}
