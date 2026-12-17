import { Database } from "bun:sqlite"
import { constants } from "node:fs"
import { lstat, open } from "node:fs/promises"
import { isAbsolute, join, resolve } from "node:path"
import type { WorkspaceToolsPluginOptions } from "../src/conversation/workspace-file-tools"

type WorkspaceLedger = WorkspaceToolsPluginOptions["ledger"]
type LedgerTransaction = {
  get<T = unknown>(key: string): Promise<T | undefined>
  put(key: string, value: unknown): Promise<void>
}

export interface StandaloneLedgerTransaction extends LedgerTransaction {
  delete(key: string): Promise<boolean>
  list<T = unknown>(options?: { prefix?: string; limit?: number }): Promise<Map<string, T>>
}

const DATABASE_NAME = "workspace-tools.sqlite"
const transactionTails = new Map<string, Promise<unknown>>()

export interface StandaloneWorkspaceLedger {
  ledger: WorkspaceLedger
  transaction<T>(callback: (transaction: StandaloneLedgerTransaction) => Promise<T>, current?: () => boolean): Promise<T>
  close(): Promise<void>
}

function currentUID(): number {
  const uid = process.getuid?.()
  if (uid === undefined) throw new Error("Cannot verify standalone ledger ownership on this platform")
  return uid
}

function isPrivate(mode: number): boolean {
  return (mode & 0o077) === 0
}

async function verifyStateDirectory(directory: string): Promise<string> {
  if (!isAbsolute(directory)) throw new TypeError("Standalone ledger state directory must be absolute")
  const path = resolve(directory)
  const metadata = await lstat(path)
  if (metadata.isSymbolicLink() || !metadata.isDirectory() || metadata.uid !== currentUID() || !isPrivate(metadata.mode)) {
    throw new Error("Standalone ledger state directory must be an owned, private, real directory")
  }
  return path
}

async function verifyPrivateDatabase(path: string): Promise<void> {
  const metadata = await lstat(path)
  if (metadata.isSymbolicLink() || !metadata.isFile() || metadata.uid !== currentUID() || !isPrivate(metadata.mode) || metadata.nlink !== 1) {
    throw new Error("Standalone ledger database must be a private, owned, regular file without aliases")
  }
}

async function createPrivateDatabase(path: string): Promise<void> {
  const handle = await open(path, constants.O_CREAT | constants.O_EXCL | constants.O_RDWR | constants.O_NOFOLLOW, 0o600)
  try {
    await handle.chmod(0o600)
  } finally {
    await handle.close()
  }
  await verifyPrivateDatabase(path)
}

function isCode(error: unknown, code: string): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === code
}

function validKey(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 4096 && !value.includes("\0")
}

function encodeValue(value: unknown): string {
  const serialized = JSON.stringify(value)
  if (serialized === undefined) throw new TypeError("Standalone ledger values must be JSON serializable")
  return serialized
}

function standaloneListBounds(options: { prefix?: string; limit?: number }): { prefix: string; prefixLength: number; limit: number } {
  const prefix = options.prefix ?? ""
  const limit = options.limit ?? 256
  if (typeof prefix !== "string" || prefix.length > 4096 || prefix.includes("\0")) throw new TypeError("Standalone ledger prefix is invalid")
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1000) throw new RangeError("Standalone ledger list limit must be between 1 and 1000")
  return { prefix, prefixLength: Array.from(prefix).length, limit }
}

function parseListedRows<T>(rows: Array<{ key: unknown; value: unknown }>): Map<string, T> {
  const result = new Map<string, T>()
  for (const row of rows) {
    if (typeof row.key !== "string" || typeof row.value !== "string") throw new Error("Standalone ledger row is malformed")
    try { result.set(row.key, JSON.parse(row.value) as T) }
    catch { throw new Error("Standalone ledger row contains malformed JSON") }
  }
  return result
}

function enqueueDatabaseTransaction<T>(databasePath: string, task: () => Promise<T>): Promise<T> {
  const previous = transactionTails.get(databasePath) ?? Promise.resolve()
  const result = previous.then(task, task)
  const tail = result.then(() => undefined, () => undefined)
  transactionTails.set(databasePath, tail)
  void tail.then(() => { if (transactionTails.get(databasePath) === tail) transactionTails.delete(databasePath) })
  return result
}

function validateColumns(db: Database): void {
  const columns = db.query("PRAGMA table_info(kv)").all() as Array<Record<string, unknown>>
  const schema = columns.map(column => [column.name, column.type, column.notnull, column.pk].join(":")).join("|")
  if (schema !== "key:TEXT:1:1|value:TEXT:1:0" && schema !== "key:TEXT:0:1|value:TEXT:1:0") {
    throw new Error("Standalone ledger database schema is unsupported")
  }
  const objects = db.query("SELECT type, name FROM sqlite_master WHERE name NOT GLOB 'sqlite_*' LIMIT 2").all() as Array<Record<string, unknown>>
  if (objects.length !== 1 || objects[0]?.type !== "table" || objects[0]?.name !== "kv") {
    throw new Error("Standalone ledger database contains unexpected schema objects")
  }
}

function validateIntegrity(db: Database): void {
  const check = db.query("PRAGMA quick_check").get() as Record<string, unknown> | undefined
  if (check?.quick_check !== "ok") throw new Error("Standalone ledger database integrity check failed")
}

function validateRows(db: Database): void {
  const malformedKey = db.query("SELECT 1 FROM kv WHERE typeof(key) != 'text' OR length(key) < 1 OR length(key) > 4096 OR instr(key, char(0)) > 0 LIMIT 1").get()
  if (malformedKey) throw new Error("Standalone ledger contains malformed data")
  const malformedValue = db.query("SELECT 1 FROM kv WHERE typeof(value) != 'text' OR json_valid(value) != 1 LIMIT 1").get()
  if (malformedValue) throw new Error("Standalone ledger contains malformed JSON")
}

function validateSchema(db: Database): void {
  validateColumns(db)
  validateIntegrity(db)
  validateRows(db)
}

async function verifySidecars(databasePath: string): Promise<void> {
  for (const suffix of ["-journal", "-wal", "-shm"]) {
    try {
      const metadata = await lstat(databasePath + suffix)
      if (metadata.isSymbolicLink() || !metadata.isFile() || metadata.uid !== currentUID() ||
        !isPrivate(metadata.mode) || metadata.nlink !== 1) {
        throw new Error("Standalone ledger SQLite sidecar must be private, owned, regular, and unaliased")
      }
    } catch (error) {
      if (!isCode(error, "ENOENT")) throw error
    }
  }
}

async function requireNoSidecars(databasePath: string): Promise<void> {
  for (const suffix of ["-journal", "-wal", "-shm"]) {
    try {
      await lstat(databasePath + suffix)
      throw new Error("Standalone ledger cannot be provisioned while orphaned SQLite sidecars exist")
    } catch (error) {
      if (!isCode(error, "ENOENT")) throw error
    }
  }
}

/** Explicitly provision the private SQLite receipt ledger before starting standalone CodeMode. */
export async function provisionStandaloneWorkspaceLedger(stateDirectory: string): Promise<void> {
  const root = await verifyStateDirectory(stateDirectory)
  const databasePath = join(root, DATABASE_NAME)
  await requireNoSidecars(databasePath)
  await createPrivateDatabase(databasePath)
  let db: Database | undefined
  try {
    db = new Database(databasePath, { create: false, readwrite: true })
    db.exec("PRAGMA trusted_schema = OFF; PRAGMA synchronous = FULL; PRAGMA journal_mode = DELETE; CREATE TABLE kv (key TEXT PRIMARY KEY NOT NULL, value TEXT NOT NULL)")
    validateSchema(db)
  } finally {
    db?.close()
  }
}

/** Open an existing private SQLite receipt ledger without creating or repairing files. */
export async function openStandaloneWorkspaceLedger(stateDirectory: string): Promise<StandaloneWorkspaceLedger> {
  const root = await verifyStateDirectory(stateDirectory)
  const databasePath = join(root, DATABASE_NAME)
  // Refuse absent or aliased state before SQLite opens it and can recover a hot journal.
  await verifyPrivateDatabase(databasePath)
  await verifySidecars(databasePath)

  // SQLite may need to roll back a hot journal before it can read the schema.
  const db = new Database(databasePath, { create: false, readwrite: true })
  try {
    db.exec("PRAGMA trusted_schema = OFF; PRAGMA synchronous = FULL; PRAGMA busy_timeout = 10000;")
    const mode = db.query<{ journal_mode: string }, []>("PRAGMA journal_mode").get()
    if (mode?.journal_mode !== "delete") throw new Error("Standalone ledger journal mode is unsupported")
    validateSchema(db)
  } catch (error) {
    db.close()
    throw error
  }

  let tail: Promise<unknown> = Promise.resolve()
  let closing: Promise<void> | undefined
  let closed = false

  async function runTransaction<T>(callback: (transaction: StandaloneLedgerTransaction) => Promise<T>, current?: () => boolean): Promise<T> {
    if (closed) throw new Error("Standalone ledger is closed")
    db.exec("BEGIN IMMEDIATE")
    let active = true
    const transaction: StandaloneLedgerTransaction = {
      async get<TValue = unknown>(key: string): Promise<TValue | undefined> {
        if (!active) throw new Error("Standalone ledger transaction has ended")
        if (!validKey(key)) throw new TypeError("Standalone ledger key is invalid")
        const row = db.query("SELECT value FROM kv WHERE key = ?").get(key) as { value: unknown } | null
        if (!row) return undefined
        if (typeof row.value !== "string") throw new Error("Standalone ledger row is malformed")
        try { return JSON.parse(row.value) as TValue } catch { throw new Error("Standalone ledger row contains malformed JSON") }
      },
      async put(key: string, value: unknown): Promise<void> {
        if (!active) throw new Error("Standalone ledger transaction has ended")
        if (!validKey(key)) throw new TypeError("Standalone ledger key is invalid")
        const serialized = encodeValue(value)
        db.query("INSERT INTO kv(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(key, serialized)
      },
      async delete(key: string): Promise<boolean> {
        if (!active) throw new Error("Standalone ledger transaction has ended")
        if (!validKey(key)) throw new TypeError("Standalone ledger key is invalid")
        return db.query("DELETE FROM kv WHERE key = ?").run(key).changes > 0
      },
      async list<TValue = unknown>(options: { prefix?: string; limit?: number } = {}): Promise<Map<string, TValue>> {
        if (!active) throw new Error("Standalone ledger transaction has ended")
        const { prefix, prefixLength, limit } = standaloneListBounds(options)
        const rows = db.query("SELECT key, value FROM kv WHERE substr(key, 1, ?) = ? ORDER BY key LIMIT ?")
          .all(prefixLength, prefix, limit + 1) as Array<{ key: unknown; value: unknown }>
        if (rows.length > limit) throw new Error(`Standalone conversation list cap exceeded (${limit})`)
        return parseListedRows<TValue>(rows)
      },
    }
    try {
      const result = await callback(transaction)
      active = false
      // Retirement can run in a microtask after the last awaited write.
      if (current && !current()) throw new Error("Standalone transaction owner retired")
      db.exec("COMMIT")
      return result
    } catch (error) {
      active = false
      // SQLite can roll back automatically on errors such as SQLITE_FULL.
      if (db.inTransaction) db.exec("ROLLBACK")
      throw error
    }
  }

  function schedule<T>(callback: (transaction: StandaloneLedgerTransaction) => Promise<T>, current?: () => boolean): Promise<T> {
    if (closed || closing) return Promise.reject(new Error("Standalone ledger is closing or closed"))
    const previous = tail
    const run = () => runTransaction(callback, current)
    const result = enqueueDatabaseTransaction(databasePath, () => previous.then(run, run))
    tail = result.then(() => undefined, () => undefined)
    return result
  }

  const ledger: WorkspaceLedger = {
    transaction<T>(callback: (transaction: LedgerTransaction) => Promise<T>): Promise<T> {
      return schedule(transaction => callback(transaction))
    },
  }

  return {
    ledger,
    transaction: schedule,
    close(): Promise<void> {
      if (closing) return closing
      closing = (async () => {
        await tail
        closed = true
        db.close()
      })()
      return closing
    },
  }
}
