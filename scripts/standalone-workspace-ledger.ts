import { Database } from "bun:sqlite"
import { AsyncLocalStorage } from "node:async_hooks"
import { closeSync, constants, fsyncSync, openSync } from "node:fs"
import { lstat, open } from "node:fs/promises"
import { join } from "node:path"
import type { SettingsInventoryPage } from "../src/settings-inventory-pages"
import type { WorkspaceToolsPluginOptions } from "../src/conversation/workspace-file-tools"
import {
  acquireLease, acquireLedgerLock, assertTransactionOwner, currentUID, isPrivate, normalizeExpectedFence,
  OWNER_PREFIX, ownershipMode, persistOwnerOnMutation, readOwnerRow, releaseLease,
  verifyOpenedDirectory, verifyStateDirectory, StandaloneLedgerOwnedError,
  StandaloneLedgerStaleGenerationError, StandaloneLedgerTransactionRetiredError,
  type LedgerLease, type StandaloneLedgerFence, type StandaloneLedgerOpenOptions, type StateDirectory,
} from "./standalone-ledger-owner"
import {
  STANDALONE_LEGACY_FIXTURE_VERSION,
  STANDALONE_LEDGER_IMPORT_KEY,
  STANDALONE_LEDGER_MIGRATION_PREFIX,
  STANDALONE_LEDGER_SCHEMA_KEY,
  assertBinaryKeyCollation,
  assertKnownMigrationReceipts,
  encodeSchemaRecord,
  hasReservedLedgerPrefix,
  isDigest,
  isWritableMetadataKey,
  parseLedgerMetadataRows,
  persistSchemaOnMutation,
  readLedgerMetadata,
  type StandaloneLedgerMetadata,
} from "./standalone-ledger-schema"
import {
  STANDALONE_LEDGER_MIGRATIONS,
  assertMigrationDigests,
  ledgerSchemaVersion,
  readLegacyFixture,
  replayLegacyImport,
  sameLegacyRows,
  validateMigrationSteps,
  type LegacyFixtureRow,
  type StandaloneLedgerMigrateOptions,
  type StandaloneLedgerMigration,
  type StandaloneLedgerMigrationResult,
  type StandaloneLegacyImportOptions,
  type StandaloneLegacyImportResult,
} from "./standalone-ledger-migration"

export type { StandaloneLedgerFence, StandaloneLedgerOpenOptions } from "./standalone-ledger-owner"
export { StandaloneLedgerOwnedError, StandaloneLedgerStaleGenerationError, StandaloneLedgerTransactionRetiredError } from "./standalone-ledger-owner"
export {
  STANDALONE_LEDGER_SCHEMA_VERSION,
  STANDALONE_LEDGER_SCHEMA_KEY,
  STANDALONE_LEGACY_FIXTURE_VERSION,
  STANDALONE_LEGACY_MAX_ROWS,
  STANDALONE_LEGACY_MAX_KEY_LENGTH,
  STANDALONE_LEGACY_MAX_VALUE_BYTES,
  STANDALONE_LEGACY_MAX_TOTAL_BYTES,
  STANDALONE_LEGACY_MAX_FILE_BYTES,
  type StandaloneLedgerSchemaRecord,
  type StandaloneLedgerMigrationReceipt,
  type StandaloneLedgerImportRecord,
  type StandaloneLedgerMetadata,
} from "./standalone-ledger-schema"
export type {
  LegacyFixtureRow,
  LegacyFixtureSource,
  StandaloneLedgerMigrateOptions,
  StandaloneLedgerMigration,
  StandaloneLedgerMigrationResult,
  StandaloneLegacyImportOptions,
  StandaloneLegacyImportResult,
} from "./standalone-ledger-migration"
export { STANDALONE_LEDGER_MIGRATIONS, legacyFixtureDigest } from "./standalone-ledger-migration"

type WorkspaceLedger = WorkspaceToolsPluginOptions["ledger"]
type LedgerTransaction = {
  get<T = unknown>(key: string): Promise<T | undefined>
  put(key: string, value: unknown): Promise<void>
}

export interface StandaloneLedgerTransaction extends LedgerTransaction {
  delete(key: string): Promise<boolean>
  list<T = unknown>(options?: { prefix?: string; limit?: number }): Promise<Map<string, T>>
  listPage?<T = unknown>(options: SettingsInventoryPage): Promise<Map<string, T>>
}

const DATABASE_NAME = "workspace-tools.sqlite"
export const STANDALONE_LEDGER_MAX_PENDING_TRANSACTIONS = 64
const transactionTails = new Map<string, Promise<unknown>>()
// Reserve before awaiting the process lease. Ordinary opens can share one
// generation; a recovering host needs the directory to itself through close.
const directoryUsers = new Map<string, number | "recovery">()
const pendingTransactions = new Map<string, number>()
// All exclusive handles for this directory share the same frozen fence. A
// submission invalidates a quiet interval immediately, even if it later rolls
// back or restores identical state. No durable activity or authority is minted.
const quietIntervals = new WeakMap<StandaloneLedgerFence, object>()
export function watchLedgerActivity(fence: StandaloneLedgerFence) {
  const interval = quietIntervals.get(fence) ?? {}
  quietIntervals.set(fence, interval)
  return () => quietIntervals.get(fence) === interval
}

const nestedTransactions = new AsyncLocalStorage<{ key: string; active: boolean }>()

export interface StandaloneWorkspaceLedger {
  ledger: WorkspaceLedger
  /** The durable generation this process lease owns. Advance only by reopening after the last handle closes. */
  readonly fence: StandaloneLedgerFence
  /** Per-handle monotonic admission-to-start times; excludes refused submissions. */
  queueWait(): Readonly<{ started: number; lastMs: number; maxMs: number }>
  transaction<T>(
    callback: (transaction: StandaloneLedgerTransaction) => Promise<T>,
    current?: () => boolean,
    expectedFence?: StandaloneLedgerFence,
  ): Promise<T>
  /** Apply registered schema migrations exactly once per deterministic ID and digest. */
  migrate(options?: StandaloneLedgerMigrateOptions): Promise<StandaloneLedgerMigrationResult>
  /** Explicitly import a versioned legacy SQLite fixture into an empty or identical ledger. */
  importLegacyFixture(options: StandaloneLegacyImportOptions): Promise<StandaloneLegacyImportResult>
  close(): Promise<void>
}

/** A transaction callback attempted to await another transaction on the same ledger. */
export class StandaloneLedgerNestedTransactionError extends Error {
  readonly code = "STANDALONE_LEDGER_NESTED_TRANSACTION"

  constructor(message = "Standalone ledger nested transaction refused. Complete the current transaction before starting another.", options?: ErrorOptions) {
    super(message, options)
    this.name = "StandaloneLedgerNestedTransactionError"
  }
}

/** The bounded transaction queue refused another waiter before it could stall the owner. */
export class StandaloneLedgerOverloadError extends Error {
  readonly code = "STANDALONE_LEDGER_OVERLOAD"

  constructor(message = "Standalone ledger transaction queue is overloaded. Retry after the active owner drains.", options?: ErrorOptions) {
    super(message, options)
    this.name = "StandaloneLedgerOverloadError"
  }
}

/** The directory barrier failed after SQLite returned commit, or the handle it poisoned was reused. */
export class StandaloneLedgerCommitUncertainError extends Error {
  readonly code = "STANDALONE_LEDGER_COMMIT_UNCERTAIN"

  constructor(message = "Commit uncertain. Inspect the original operation and reopen the standalone ledger before retrying.", options?: ErrorOptions) {
    super(message, options)
    this.name = "StandaloneLedgerCommitUncertainError"
  }
}

export type StandaloneLedgerBarrierPhase = "provision" | "transaction"

export interface StandaloneLedgerBarrierContext {
  readonly phase: StandaloneLedgerBarrierPhase
  readonly directory: string
}

/** Test-only fault injection seam. Production code never reads hooks or environment switches. */
export interface StandaloneLedgerBarrierHooks {
  readonly beforeCommit?: (context: StandaloneLedgerBarrierContext) => void
  readonly beforeDirectoryOpen?: (context: StandaloneLedgerBarrierContext) => void
  readonly beforeDirectorySync?: (context: StandaloneLedgerBarrierContext) => void
  readonly directorySync?: (context: StandaloneLedgerBarrierContext, sync: () => void) => void
  readonly directoryClose?: (context: StandaloneLedgerBarrierContext, close: () => void) => void
}

let testBarrierHooks: StandaloneLedgerBarrierHooks | undefined

export function setStandaloneLedgerBarrierHooksForTests(hooks: StandaloneLedgerBarrierHooks | undefined): void {
  testBarrierHooks = hooks
}

let testMigrationSteps: readonly StandaloneLedgerMigration[] | undefined

/** Test-only migration registry seam. Production code never reads hooks or environment switches. */
export function setStandaloneLedgerMigrationStepsForTests(steps: readonly StandaloneLedgerMigration[] | undefined): void {
  testMigrationSteps = steps
}

function barrierError(phase: StandaloneLedgerBarrierPhase, cause: unknown): StandaloneLedgerCommitUncertainError {
  const message = phase === "provision"
    ? "Commit uncertain. Standalone ledger provisioning may not be durable; inspect the state directory before retrying."
    : "Commit uncertain. Inspect the original operation and reopen the standalone ledger before retrying."
  return new StandaloneLedgerCommitUncertainError(message, { cause })
}

function openVerifiedDirectory(
  directory: StateDirectory,
  hooks: StandaloneLedgerBarrierHooks | undefined,
  context: StandaloneLedgerBarrierContext,
): number {
  hooks?.beforeDirectoryOpen?.(context)
  const opened = openSync(directory.path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
  try {
    verifyOpenedDirectory(opened, directory)
    return opened
  } catch (error) {
    try {
      closeSync(opened)
    } catch {
      // Preserve the identity failure; the descriptor close error is secondary.
    }
    throw error
  }
}

function syncOpenedDirectory(
  fd: number,
  hooks: StandaloneLedgerBarrierHooks | undefined,
  context: StandaloneLedgerBarrierContext,
): void {
  hooks?.beforeDirectorySync?.(context)
  const sync = () => fsyncSync(fd)
  if (hooks?.directorySync) hooks.directorySync(context, sync)
  else sync()
}

function closeOpenedDirectory(
  fd: number,
  hooks: StandaloneLedgerBarrierHooks | undefined,
  context: StandaloneLedgerBarrierContext,
): void {
  const close = () => closeSync(fd)
  if (hooks?.directoryClose) hooks.directoryClose(context, close)
  else close()
}

function runBeforeCommitHook(directory: string): void {
  testBarrierHooks?.beforeCommit?.({ phase: "transaction", directory })
}

// SQLite DELETE/FULL fsyncs the journal and database but omits a post-unlink
// directory sync. Verify the original private directory and fsync it before ACK.
function syncStateDirectory(directory: StateDirectory, phase: StandaloneLedgerBarrierPhase): void {
  const hooks = testBarrierHooks
  const context: StandaloneLedgerBarrierContext = { phase, directory: directory.path }
  let fd: number | undefined
  let failure: unknown
  let failed = false
  try {
    fd = openVerifiedDirectory(directory, hooks, context)
    syncOpenedDirectory(fd, hooks, context)
  } catch (error) {
    failed = true
    failure = error
  }
  if (fd !== undefined) {
    try {
      closeOpenedDirectory(fd, hooks, context)
    } catch (error) {
      if (!failed) {
        failed = true
        failure = error
      }
    }
  }
  if (failed) throw barrierError(phase, failure)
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
  return typeof value === "string" && value.length > 0 && value.length <= 4096 && !value.includes("\0") && !hasReservedLedgerPrefix(value)
}

export function encodeLedgerValue(value: unknown): string {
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

// Bound the final seek before later scopes, even when this prefix has no rows.
function prefixEnd(prefix: string): string | undefined {
  const points = Array.from(prefix)
  while (points.length) {
    const code = points.pop()?.codePointAt(0)
    if (code !== undefined && code < 0x10ffff) return points.join("") + String.fromCodePoint(code === 0xd7ff ? 0xe000 : code + 1)
  }
  return undefined
}

function listLedgerPage<T>(db: Database, options: SettingsInventoryPage) {
  if (typeof options.prefix !== "string" || !Number.isSafeInteger(options.limit)) throw new TypeError("Invalid ledger page")
  const { prefix, prefixLength, limit } = standaloneListBounds(options)
  const { startAfter } = options
  if (startAfter !== undefined && (!validKey(startAfter) || !startAfter.startsWith(prefix))) {
    throw new TypeError("Standalone ledger cursor is outside the requested prefix")
  }
  const end = prefixEnd(prefix)
  const rows = db.query(`SELECT key, value FROM kv
    WHERE key >= ? COLLATE BINARY AND key != ? COLLATE BINARY ${end ? "AND key < ? COLLATE BINARY" : ""}
    AND lower(substr(key, 1, ?)) != ? COLLATE BINARY
    AND substr(key, 1, ?) COLLATE BINARY = ? COLLATE BINARY
    ORDER BY key COLLATE BINARY LIMIT ?`)
    .all(startAfter ?? prefix, startAfter ?? "", ...(end ? [end] : []), OWNER_PREFIX.length, OWNER_PREFIX.toLowerCase(), prefixLength, prefix, limit)
  return parseListedRows<T>(rows as Array<{ key: unknown; value: unknown }>)
}

interface LedgerInternalAccess {
  readMetadataRows(): Array<{ key: string; value: string }>
  writeMetadataRow(key: string, raw: string): void
  putSerialized(key: string, raw: string): void
  listUserRows(): LegacyFixtureRow[]
}

function rawRows(db: Database, query: string, ...params: Array<string | number>): LegacyFixtureRow[] {
  const rows = db.query(query).all(...params) as Array<{ key: unknown; value: unknown }>
  return rows.map(row => {
    if (typeof row.key !== "string" || typeof row.value !== "string") throw new Error("Standalone ledger row is malformed")
    return { key: row.key, value: row.value }
  })
}

function rawMetadataRows(db: Database): Array<{ key: string; value: string }> {
  return rawRows(db, "SELECT key, value FROM kv WHERE lower(substr(key, 1, ?)) = ? COLLATE BINARY ORDER BY key COLLATE BINARY",
    OWNER_PREFIX.length, OWNER_PREFIX.toLowerCase())
}

function rawUserRows(db: Database): LegacyFixtureRow[] {
  return rawRows(db, "SELECT key, value FROM kv WHERE lower(substr(key, 1, ?)) != ? COLLATE BINARY ORDER BY key COLLATE BINARY",
    OWNER_PREFIX.length, OWNER_PREFIX.toLowerCase())
}

function createInternalAccess(db: Database, markMutated: () => void): LedgerInternalAccess {
  return {
    readMetadataRows: () => rawMetadataRows(db),
    writeMetadataRow(key: string, raw: string) {
      if (!isWritableMetadataKey(key)) throw new TypeError("Standalone ledger metadata key is invalid")
      if (typeof raw !== "string") throw new TypeError("Standalone ledger metadata value is invalid")
      markMutated()
      db.query("INSERT INTO kv(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(key, raw)
    },
    putSerialized(key: string, raw: string) {
      if (!validKey(key)) throw new TypeError("Standalone ledger key is invalid")
      if (typeof raw !== "string") throw new TypeError("Standalone ledger value is invalid")
      try { JSON.parse(raw) } catch { throw new Error("Standalone ledger row contains malformed JSON") }
      markMutated()
      db.query("INSERT INTO kv(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(key, raw)
    },
    listUserRows: () => rawUserRows(db),
  }
}

function adjustPendingTransactions(key: string, delta: 1 | -1): number {
  const next = (pendingTransactions.get(key) ?? 0) + delta
  if (next <= 0) pendingTransactions.delete(key)
  else pendingTransactions.set(key, next)
  return next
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
  assertBinaryKeyCollation(db, () => new Error("Standalone ledger database key collation is unsupported"))
  const objects = db.query("SELECT type, name FROM sqlite_master WHERE name NOT GLOB 'sqlite_*' LIMIT 2").all() as Array<Record<string, unknown>>
  if (objects.length !== 1 || objects[0]?.type !== "table" || objects[0]?.name !== "kv") {
    throw new Error("Standalone ledger database contains unexpected schema objects")
  }
}

function validateIntegrity(db: Database): void {
  const check = db.query("PRAGMA quick_check").get() as Record<string, unknown> | undefined
  if (check?.quick_check !== "ok") throw new Error("Standalone ledger database integrity check failed")
}

function validateRows(db: Database): StandaloneLedgerMetadata {
  const malformedKey = db.query("SELECT 1 FROM kv WHERE typeof(key) != 'text' OR length(key) < 1 OR length(key) > 4096 OR instr(key, char(0)) > 0 LIMIT 1").get()
  if (malformedKey) throw new Error("Standalone ledger contains malformed data")
  const malformedValue = db.query("SELECT 1 FROM kv WHERE typeof(value) != 'text' OR json_valid(value) != 1 LIMIT 1").get()
  if (malformedValue) throw new Error("Standalone ledger contains malformed JSON")
  return readLedgerMetadata(db)
}

function registeredMigrations(): readonly StandaloneLedgerMigration[] {
  return testMigrationSteps ?? STANDALONE_LEDGER_MIGRATIONS
}

function validateSchema(db: Database): void {
  validateColumns(db)
  validateIntegrity(db)
  const metadata = validateRows(db)
  readOwnerRow(db)
  assertKnownMigrationReceipts(metadata, registeredMigrations().map(step => step.id))
}

function validateOpenedDatabase(db: Database): void {
  db.exec("PRAGMA trusted_schema = OFF; PRAGMA synchronous = FULL; PRAGMA busy_timeout = 10000;")
  const mode = db.query<{ journal_mode: string }, []>("PRAGMA journal_mode").get()
  if (mode?.journal_mode !== "delete") throw new Error("Standalone ledger journal mode is unsupported")
  validateSchema(db)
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

function validateStandaloneDatabase(db: Database): void {
  try {
    validateOpenedDatabase(db)
  } catch (error) {
    db.close()
    throw error
  }
}

/** Explicitly provision the private SQLite receipt ledger before starting standalone CodeMode. */
export async function provisionStandaloneWorkspaceLedger(stateDirectory: string, options: StandaloneLedgerOpenOptions = {}): Promise<void> {
  const ownership = ownershipMode(options)
  const root = await verifyStateDirectory(stateDirectory)
  const databasePath = join(root.path, DATABASE_NAME)
  await requireNoSidecars(databasePath)
  const lock = ownership === "exclusive" ? await acquireLedgerLock(root, databasePath, true) : undefined
  try {
    if (!lock?.createdDatabase) await createPrivateDatabase(databasePath)
    let db: Database | undefined
    try {
      db = new Database(databasePath, { create: false, readwrite: true })
      db.exec("PRAGMA trusted_schema = OFF; PRAGMA synchronous = FULL; PRAGMA journal_mode = DELETE;")
      db.exec("CREATE TABLE kv (key TEXT PRIMARY KEY NOT NULL, value TEXT NOT NULL)")
      db.query("INSERT INTO kv(key,value) VALUES(?,?)").run(STANDALONE_LEDGER_SCHEMA_KEY, encodeSchemaRecord())
      validateSchema(db)
    } finally {
      db?.close()
    }
    syncStateDirectory(root, "provision")
  } finally {
    await lock?.release()
  }
}

function reserveDirectory(ledgerKey: string, recovery: boolean) {
  const users = directoryUsers.get(ledgerKey) ?? 0
  if (users === "recovery" || (recovery && users > 0)) {
    throw new StandaloneLedgerOwnedError("Standalone ledger already has an active owner")
  }
  directoryUsers.set(ledgerKey, recovery ? "recovery" : users + 1)
}

/** Open an existing private SQLite receipt ledger without creating or repairing files. */
export async function openStandaloneWorkspaceLedger(
  stateDirectory: string,
  options: StandaloneLedgerOpenOptions & { readonly recovery?: true } = {},
): Promise<StandaloneWorkspaceLedger> {
  const ownership = ownershipMode(options)
  const root = await verifyStateDirectory(stateDirectory)
  const databasePath = join(root.path, DATABASE_NAME)
  const ledgerKey = `${root.dev}:${root.ino}`
  // Refuse absent or aliased state before SQLite opens it and can recover a hot journal.
  await verifyPrivateDatabase(databasePath)
  await verifySidecars(databasePath)

  const recovery = options.recovery === true
  if (recovery && ownership !== "exclusive") throw new Error("Recovery requires exclusive ownership")
  reserveDirectory(ledgerKey, recovery)
  let lease: LedgerLease | undefined
  async function releaseOwner() {
    try {
      if (lease) await releaseLease(lease)
    } finally {
      const remaining = directoryUsers.get(ledgerKey)
      if (typeof remaining === "number" && remaining > 1) directoryUsers.set(ledgerKey, remaining - 1)
      else directoryUsers.delete(ledgerKey)
    }
  }
  let db: Database
  try {
    if (ownership === "exclusive") lease = await acquireLease(root, databasePath, validateOpenedDatabase)
    // SQLite may need to roll back a hot journal before it can read the schema.
    db = new Database(databasePath, { create: false, readwrite: true })
    validateStandaloneDatabase(db)
  } catch (error) {
    await releaseOwner()
    throw error
  }
  const fence: StandaloneLedgerFence = lease?.fence ?? Object.freeze({ generation: 0, ownerNonce: "unmanaged" })
  const previousGeneration = lease?.previousGeneration ?? 0
  const wait = { started: 0, lastMs: 0, maxMs: 0 }

  let tail: Promise<unknown> = Promise.resolve()
  let closing: Promise<void> | undefined
  let closed = false
  let poisoned = false
  let poisonedCause: unknown
  let databaseClosed = false

  function closeDatabase(): void {
    if (databaseClosed) return
    db.close()
    databaseClosed = true
  }

  function poisonLedger(error: StandaloneLedgerCommitUncertainError): void {
    poisoned = true
    poisonedCause ??= error.cause ?? error
    try {
      closeDatabase()
    } catch {
      // The barrier failure stays primary; closing cannot restore certainty.
    }
  }

  function poisonedError(): StandaloneLedgerCommitUncertainError {
    return new StandaloneLedgerCommitUncertainError(
      "Commit uncertain. The standalone ledger handle is poisoned after a failed directory barrier; reopen and inspect the original operation before retrying.",
      { cause: poisonedCause },
    )
  }

  function checkExpectedFence(expectedFence: StandaloneLedgerFence | undefined): void {
    if (expectedFence === undefined) return
    const expected = normalizeExpectedFence(expectedFence)
    if (expected.generation !== fence.generation || expected.ownerNonce !== fence.ownerNonce) {
      throw new StandaloneLedgerStaleGenerationError()
    }
  }

  async function runTransaction<T>(
    callback: (transaction: StandaloneLedgerTransaction, internal: LedgerInternalAccess) => Promise<T>,
    current?: () => boolean,
    expectedFence?: StandaloneLedgerFence,
  ): Promise<T> {
    if (poisoned) throw poisonedError()
    if (closed) throw new Error("Standalone ledger is closed")
    checkExpectedFence(expectedFence)
    db.exec("BEGIN IMMEDIATE")
    let active = true
    let mutated = false
    const internal = createInternalAccess(db, () => { mutated = true })
    const transaction: StandaloneLedgerTransaction = {
      async get<TValue = unknown>(key: string): Promise<TValue | undefined> {
        if (!active) throw new Error("Standalone ledger transaction has ended")
        if (!validKey(key)) throw new TypeError("Standalone ledger key is invalid")
        const row = db.query("SELECT value FROM kv WHERE key = ? COLLATE BINARY").get(key) as { value: unknown } | null
        if (!row) return undefined
        if (typeof row.value !== "string") throw new Error("Standalone ledger row is malformed")
        try { return JSON.parse(row.value) as TValue } catch { throw new Error("Standalone ledger row contains malformed JSON") }
      },
      async put(key: string, value: unknown): Promise<void> {
        if (!active) throw new Error("Standalone ledger transaction has ended")
        if (!validKey(key)) throw new TypeError("Standalone ledger key is invalid")
        const serialized = encodeLedgerValue(value)
        mutated = true
        db.query("INSERT INTO kv(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(key, serialized)
      },
      async delete(key: string): Promise<boolean> {
        if (!active) throw new Error("Standalone ledger transaction has ended")
        if (!validKey(key)) throw new TypeError("Standalone ledger key is invalid")
        mutated = true
        return db.query("DELETE FROM kv WHERE key = ? COLLATE BINARY").run(key).changes > 0
      },
      async list<TValue = unknown>(options: { prefix?: string; limit?: number } = {}): Promise<Map<string, TValue>> {
        if (!active) throw new Error("Standalone ledger transaction has ended")
        const { prefix, prefixLength, limit } = standaloneListBounds(options)
        const rows = db.query("SELECT key, value FROM kv WHERE lower(substr(key, 1, ?)) != ? COLLATE BINARY AND substr(key, 1, ?) COLLATE BINARY = ? COLLATE BINARY ORDER BY key COLLATE BINARY LIMIT ?")
          .all(OWNER_PREFIX.length, OWNER_PREFIX.toLowerCase(), prefixLength, prefix, limit + 1) as Array<{ key: unknown; value: unknown }>
        if (rows.length > limit) throw new Error(`Standalone conversation list cap exceeded (${limit})`)
        return parseListedRows<TValue>(rows)
      },
      async listPage<TValue>(options: SettingsInventoryPage): Promise<Map<string, TValue>> {
        if (!active) throw new Error("Standalone ledger transaction has ended")
        return listLedgerPage<TValue>(db, options)
      },
    }
    let committed = false
    try {
      assertTransactionOwner(db, ownership, previousGeneration, fence)
      const context = { key: ledgerKey, active: true }
      let result: T
      try {
        result = await nestedTransactions.run(context, () => callback(transaction, internal))
      } finally {
        context.active = false
      }
      active = false
      // Retirement can run in a microtask after the last awaited write.
      if (current && !current()) throw new StandaloneLedgerTransactionRetiredError()
      persistSchemaOnMutation(db, mutated)
      persistOwnerOnMutation(db, mutated, ownership, fence)
      runBeforeCommitHook(root.path)
      db.exec("COMMIT")
      committed = true
      syncStateDirectory(root, "transaction")
      return result
    } catch (error) {
      active = false
      if (committed) {
        const failure = error instanceof StandaloneLedgerCommitUncertainError ? error : barrierError("transaction", error)
        poisonLedger(failure)
        throw failure
      }
      // SQLite can roll back automatically on errors such as SQLITE_FULL.
      if (db.inTransaction) db.exec("ROLLBACK")
      throw error
    }
  }

  function scheduleInternal<T>(
    callback: (transaction: StandaloneLedgerTransaction, internal: LedgerInternalAccess) => Promise<T>,
    current?: () => boolean,
    expectedFence?: StandaloneLedgerFence,
  ): Promise<T> {
    if (poisoned) return Promise.reject(poisonedError())
    if (closed || closing) return Promise.reject(new Error("Standalone ledger is closing or closed"))
    const nested = nestedTransactions.getStore()
    if (nested?.active && nested.key === ledgerKey) return Promise.reject(new StandaloneLedgerNestedTransactionError())
    if ((pendingTransactions.get(ledgerKey) ?? 0) + 1 > STANDALONE_LEDGER_MAX_PENDING_TRANSACTIONS) {
      return Promise.reject(new StandaloneLedgerOverloadError())
    }
    quietIntervals.delete(fence)
    adjustPendingTransactions(ledgerKey, 1)
    const previous = tail
    const admitted = performance.now()
    const run = () => {
      wait.started++
      wait.lastMs = performance.now() - admitted
      wait.maxMs = Math.max(wait.maxMs, wait.lastMs)
      return runTransaction(callback, current, expectedFence)
    }
    let result: Promise<T>
    try {
      result = enqueueDatabaseTransaction(ledgerKey, () => previous.then(run, run))
    } catch (error) {
      adjustPendingTransactions(ledgerKey, -1)
      return Promise.reject(error)
    }
    void result.then(() => adjustPendingTransactions(ledgerKey, -1), () => adjustPendingTransactions(ledgerKey, -1))
    tail = result.then(() => undefined, () => undefined)
    return result
  }

  function schedule<T>(
    callback: (transaction: StandaloneLedgerTransaction) => Promise<T>,
    current?: () => boolean,
    expectedFence?: StandaloneLedgerFence,
  ): Promise<T> {
    return scheduleInternal(transaction => callback(transaction), current, expectedFence)
  }

  async function migrate(options: StandaloneLedgerMigrateOptions = {}): Promise<StandaloneLedgerMigrationResult> {
    const steps = registeredMigrations()
    validateMigrationSteps(steps)
    const stepIDs = steps.map(step => step.id)
    const preflight = await scheduleInternal(async (_transaction, internal) => {
      const metadata = parseLedgerMetadataRows(internal.readMetadataRows())
      assertKnownMigrationReceipts(metadata, stepIDs)
      assertMigrationDigests(metadata, steps)
      return new Set(metadata.migrations.keys())
    }, options.current, options.expectedFence)
    const applied: string[] = []
    for (const step of steps) {
      if (preflight.has(step.id)) continue
      const didApply = await scheduleInternal(async (transaction, internal) => {
        const metadata = parseLedgerMetadataRows(internal.readMetadataRows())
        assertKnownMigrationReceipts(metadata, stepIDs)
        assertMigrationDigests(metadata, steps)
        if (metadata.migrations.has(step.id)) return false
        await step.apply(transaction)
        internal.writeMetadataRow(STANDALONE_LEDGER_MIGRATION_PREFIX + step.id, JSON.stringify({
          migrationID: step.id, digest: step.digest, appliedAt: Date.now(),
        }))
        return true
      }, options.current, options.expectedFence)
      if (didApply) applied.push(step.id)
    }
    return { applied, schemaVersion: ledgerSchemaVersion(), fence }
  }

  async function importLegacyFixture(options: StandaloneLegacyImportOptions): Promise<StandaloneLegacyImportResult> {
    if (!options || typeof options !== "object") throw new TypeError("Standalone legacy import options are invalid")
    const source = await readLegacyFixture(options.sourcePath, options.fixtureVersion, databasePath)
    if (options.expectedDigest !== undefined) {
      if (!isDigest(options.expectedDigest)) throw new TypeError("Standalone ledger legacy fixture expected digest is invalid")
      if (options.expectedDigest !== source.digest) throw new Error("Standalone ledger legacy fixture digest mismatch")
    }
    return scheduleInternal(async (_transaction, internal) => {
      const metadata = parseLedgerMetadataRows(internal.readMetadataRows())
      const destinationRows = internal.listUserRows()
      const base = {
        fixtureVersion: STANDALONE_LEGACY_FIXTURE_VERSION, digest: source.digest, rowCount: source.rows.length,
        schemaVersion: ledgerSchemaVersion(), fence,
      }
      if (metadata.legacyImport) {
        replayLegacyImport(metadata.legacyImport, source, destinationRows)
        return { ...base, imported: 0, skipped: true }
      }
      if (destinationRows.length > 0) throw new Error("Standalone ledger legacy import requires an empty destination")
      for (const row of source.rows) internal.putSerialized(row.key, row.value)
      internal.writeMetadataRow(STANDALONE_LEDGER_IMPORT_KEY, JSON.stringify({
        fixtureVersion: STANDALONE_LEGACY_FIXTURE_VERSION, digest: source.digest, rowCount: source.rows.length, importedAt: Date.now(),
      }))
      if (!sameLegacyRows(internal.listUserRows(), source.rows)) throw new Error("Standalone ledger legacy import verification failed")
      return { ...base, imported: source.rows.length, skipped: false }
    }, options.current, options.expectedFence)
  }

  const ledger: WorkspaceLedger = {
    transaction<T>(callback: (transaction: LedgerTransaction) => Promise<T>): Promise<T> {
      return schedule(transaction => callback(transaction))
    },
  }

  return {
    ledger,
    fence,
    queueWait: () => ({ ...wait }),
    transaction: schedule,
    migrate,
    importLegacyFixture,
    close(): Promise<void> {
      if (closing) return closing
      quietIntervals.delete(fence)
      closing = (async () => {
        try {
          await tail
        } finally {
          closed = true
          try {
            closeDatabase()
          } finally {
            await releaseOwner()
          }
        }
      })()
      return closing
    },
  }
}
