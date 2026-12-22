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
      } else return await withVerifiedFixture(db, marker, run)
      return await run(db)
    } finally { await db.close() }
  } finally {
    lock.release()
  }
}

export async function withVerifiedFixture<T>(db: PGlite, marker: string, run: (db: PGlite) => Promise<T>) {
  const { rows } = await db.query<{ marker: string }>("SELECT marker FROM fixture")
  if (rows.length !== 1 || rows[0]?.marker !== marker) throw new Error("Wrong fixture")
  await revision(db)
  return run(db)
}

async function revision(db: PGlite | Transaction) {
  await requireTable(db, "revisions", "version", "integer")
  const { rows } = await db.query<{ version: number }>("SELECT version FROM revisions ORDER BY version")
  if (rows.length === 1 && rows[0].version === 1) {
    const result = await db.query("SELECT to_regclass('migrated') AS relation")
    if (result.rows[0]?.relation !== null) throw new Error("Unsupported schema")
    return 1
  }
  if (rows.length !== 2 || rows[0].version !== 1 || rows[1].version !== 2) throw new Error("Unsupported schema")
  await requireTable(db, "migrated", "scope", "text")
  const { rows: mismatch } = await db.query(`
    (SELECT scope FROM migrated EXCEPT ALL SELECT scope FROM owners)
    UNION ALL
    (SELECT scope FROM owners EXCEPT ALL SELECT scope FROM migrated)`)
  if (mismatch.length) throw new Error("Unsupported schema")
  return 2
}

async function requireTable(db: PGlite | Transaction, table: string, column: string, type: string) {
  const { rows } = await db.query(`
    SELECT a.attname, format_type(a.atttypid, a.atttypmod) AS type, a.attnotnull,
      EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = c.oid AND contype = 'p'
        AND conkey = ARRAY[a.attnum] AND convalidated) AS pk,
      EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = c.oid AND contype = 'f'
        AND convalidated AND pg_get_constraintdef(oid) = 'FOREIGN KEY (scope) REFERENCES owners(scope)') AS fk
    FROM pg_class c JOIN pg_attribute a ON a.attrelid = c.oid
    WHERE c.oid = to_regclass($1) AND c.relkind = 'r' AND a.attnum > 0 AND NOT a.attisdropped`, [table])
  const value = rows[0]
  if (rows.length !== 1 || value.attname !== column || value.type !== type || !value.attnotnull ||
      !value.pk || (table === "migrated" && !value.fk)) throw new Error("Unsupported schema")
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
  if (stage === "race" || stage === "ambiguous") {
    emit({ ready: true })
    const deadline = performance.now() + 10_000
    while (!existsSync("go")) {
      if (performance.now() >= deadline) process.exit(2)
      await Bun.sleep(1)
    }
  } else if (stage !== "migrate" && stage !== "migrate-committed") process.exit(2)

  const bootstrap = stage === "race" || stage === "ambiguous" || stage === "migrate-committed"
  await locked(process.cwd(), marker, bootstrap, async db => {
    if (stage === "migrate") {
      await migrate(db, () => pause({ staged: true }))
      throw new Error("Expected a pending migration")
    }
    await initializePair(db)
    await db.exec("CREATE TABLE revisions(version int PRIMARY KEY); INSERT INTO revisions VALUES (1)")
    if (stage === "migrate-committed") {
      if (!await migrate(db)) throw new Error("Expected a fresh migration")
      // COMMIT returned, but the owner dies before acknowledging the upgrade.
      pause({ committed: true, pid: process.pid })
    }
    const { rows: [{ generation }] } = await db.query<{ generation: number }>(
      "SELECT generation FROM owners WHERE scope=$1", [scope])
    const result = await admission(db)({
      expected: generation, value: pair(process.pid), rejectCommit: false, async beforeCommit() {},
    })
    // Expose only the commit boundary; the pair itself is not acknowledged before SIGKILL.
    if (stage === "ambiguous") pause({ committed: true, pid: process.pid })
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
