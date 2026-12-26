import { Database } from "bun:sqlite"
import { createHash } from "node:crypto"
import { constants } from "node:fs"
import { lstat, mkdtemp, open, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, isAbsolute, join, resolve } from "node:path"
import type { StandaloneLedgerFence } from "./standalone-ledger-owner"
import {
  STANDALONE_LEGACY_FIXTURE_VERSION,
  STANDALONE_LEGACY_MAX_FILE_BYTES,
  STANDALONE_LEGACY_MAX_KEY_LENGTH,
  STANDALONE_LEGACY_MAX_ROWS,
  STANDALONE_LEGACY_MAX_TOTAL_BYTES,
  STANDALONE_LEGACY_MAX_VALUE_BYTES,
  STANDALONE_LEDGER_SCHEMA_VERSION,
  assertBinaryKeyCollation,
  hasReservedLedgerPrefix,
  isDigest,
  isMigrationID,
  type StandaloneLedgerMetadata,
} from "./standalone-ledger-schema"
import type { StandaloneLedgerTransaction } from "./standalone-workspace-ledger"

export interface StandaloneLedgerMigration {
  readonly id: string
  readonly digest: string
  apply(transaction: StandaloneLedgerTransaction): Promise<void>
}

export interface StandaloneLedgerMigrateOptions {
  readonly current?: () => boolean
  readonly expectedFence?: StandaloneLedgerFence
}

export interface StandaloneLedgerMigrationResult {
  readonly applied: readonly string[]
  readonly schemaVersion: number
  readonly fence: StandaloneLedgerFence
}

export interface StandaloneLegacyImportOptions {
  readonly sourcePath: string
  readonly fixtureVersion: number
  readonly expectedDigest?: string
  readonly current?: () => boolean
  readonly expectedFence?: StandaloneLedgerFence
}

export interface StandaloneLegacyImportResult {
  readonly fixtureVersion: number
  readonly digest: string
  readonly rowCount: number
  readonly imported: number
  readonly skipped: boolean
  readonly schemaVersion: number
  readonly fence: StandaloneLedgerFence
}

export interface LegacyFixtureRow {
  readonly key: string
  readonly value: string
}

export interface LegacyFixtureSource {
  readonly rows: readonly LegacyFixtureRow[]
  readonly digest: string
  readonly totalBytes: number
}

const SCHEMA_METADATA_MIGRATION_ID = "0001-schema-metadata"
// SHA-256 of "standalone-ledger-migration:0001-schema-metadata:v1".
const SCHEMA_METADATA_MIGRATION_DIGEST = "5a1e7fb1b2f4fceb69aa238355730b3e239b36b61eb04781efcf86007067c67d"

export const STANDALONE_LEDGER_MIGRATIONS: readonly StandaloneLedgerMigration[] = Object.freeze([
  Object.freeze({
    id: SCHEMA_METADATA_MIGRATION_ID,
    digest: SCHEMA_METADATA_MIGRATION_DIGEST,
    async apply(): Promise<void> {
      // The runner persists schema metadata and the migration receipt in the same checked transaction.
    },
  }),
])

let legacyFixtureOpenHook: ((path: string) => void | Promise<void>) | undefined

/** Test-only fixture-open seam. Production code never reads hooks or environment switches. */
export function setLegacyFixtureOpenHookForTests(hook: ((path: string) => void | Promise<void>) | undefined): void {
  legacyFixtureOpenHook = hook
}

export function validateMigrationSteps(steps: readonly StandaloneLedgerMigration[]): void {
  if (!Array.isArray(steps)) throw new TypeError("Standalone ledger migration list is invalid")
  const seen = new Set<string>()
  for (const step of steps) {
    if (!step || !isMigrationID(step.id) || !isDigest(step.digest) || typeof step.apply !== "function") {
      throw new TypeError("Standalone ledger migration is invalid")
    }
    if (seen.has(step.id)) throw new TypeError("Standalone ledger migration ID is duplicated: " + step.id)
    seen.add(step.id)
  }
}

export function migrationDigestConflict(id: string): Error {
  return new Error("Standalone ledger migration digest conflict for " + id)
}

export function assertMigrationDigests(metadata: StandaloneLedgerMetadata, steps: readonly StandaloneLedgerMigration[]): void {
  for (const step of steps) {
    const receipt = metadata.migrations.get(step.id)
    if (receipt && receipt.digest !== step.digest) throw migrationDigestConflict(step.id)
  }
}

export function sortLegacyRows(rows: readonly LegacyFixtureRow[]): LegacyFixtureRow[] {
  return [...rows].sort((left, right) => Buffer.compare(Buffer.from(left.key, "utf8"), Buffer.from(right.key, "utf8")))
}

export function sameLegacyRows(left: readonly LegacyFixtureRow[], right: readonly LegacyFixtureRow[]): boolean {
  const first = sortLegacyRows(left)
  const second = sortLegacyRows(right)
  if (first.length !== second.length) return false
  return first.every((row, index) => {
    const other = second[index]
    return other !== undefined && row.key === other.key && row.value === other.value
  })
}

export function legacyFixtureDigest(rows: readonly LegacyFixtureRow[]): string {
  const hash = createHash("sha256")
  hash.update("aboledger-legacy-fixture-v" + STANDALONE_LEGACY_FIXTURE_VERSION + "\n")
  for (const row of sortLegacyRows(rows)) hash.update(JSON.stringify([row.key, row.value]) + "\n")
  return hash.digest("hex")
}

function invalidFixture(message: string): Error {
  return new Error("Standalone ledger legacy fixture " + message)
}

function checkedSourcePath(sourcePath: unknown, destinationDatabasePath: string): string {
  if (typeof sourcePath !== "string" || !isAbsolute(sourcePath)) {
    throw new TypeError("Standalone legacy fixture source must be an absolute path")
  }
  const path = resolve(sourcePath)
  if (path !== sourcePath) throw invalidFixture("source path must be normalized")
  if (path === destinationDatabasePath) throw invalidFixture("source must not be the ledger database")
  return path
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await lstat(path)
    return true
  } catch (error) {
    if ((error as { code?: string }).code === "ENOENT") return false
    throw error
  }
}

type FixtureFileIdentity = { size: number; dev: number; ino: number; mtimeMs: number }

function fileIdentity(info: { size: number; dev: number; ino: number; mtimeMs: number }): FixtureFileIdentity {
  return { size: info.size, dev: info.dev, ino: info.ino, mtimeMs: info.mtimeMs }
}

function sameFixtureFile(left: FixtureFileIdentity, right: FixtureFileIdentity): boolean {
  return left.dev === right.dev && left.ino === right.ino && left.size === right.size && left.mtimeMs === right.mtimeMs
}

async function verifyParentDirectory(path: string): Promise<void> {
  const parent = dirname(path)
  const info = await lstat(parent).catch(() => { throw invalidFixture("parent directory is unavailable") })
  if (info.isSymbolicLink() || !info.isDirectory() || info.uid !== process.getuid?.() || (info.mode & 0o077) !== 0) {
    throw invalidFixture("parent directory must be an owned, private, real directory")
  }
}

async function verifyNoFixtureSidecars(path: string): Promise<void> {
  for (const suffix of ["-journal", "-wal", "-shm"]) {
    if (await pathExists(path + suffix)) throw invalidFixture("source must not have SQLite sidecars")
  }
}

type FixtureDescriptor = {
  handle: Awaited<ReturnType<typeof open>>
  identity: FixtureFileIdentity
}

type FixtureStat = {
  isFile(): boolean
  uid: number
  mode: number
  nlink: number
  size: number
  dev: number
  ino: number
  mtimeMs: number
}

async function checkedFixtureDescriptor(info: FixtureStat, destinationDatabasePath: string): Promise<FixtureFileIdentity> {
  if (!info.isFile()) throw invalidFixture("source must be a real regular file")
  if (info.uid !== process.getuid?.() || (info.mode & 0o077) !== 0) {
    throw invalidFixture("source must be a private, owned, unaliased file")
  }
  const destination = await lstat(destinationDatabasePath).catch(() => undefined)
  if (destination && destination.dev === info.dev && destination.ino === info.ino) {
    throw invalidFixture("source must not be the ledger database")
  }
  if (info.nlink !== 1) throw invalidFixture("source must be a private, owned, unaliased file")
  if (info.size > STANDALONE_LEGACY_MAX_FILE_BYTES) throw invalidFixture("source is too large")
  return fileIdentity(info)
}

async function openFixtureDescriptor(path: string, destinationDatabasePath: string): Promise<FixtureDescriptor> {
  let handle: Awaited<ReturnType<typeof open>>
  try {
    // O_NONBLOCK keeps FIFOs, sockets and devices from blocking before fstat rejects them.
    handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  } catch (error) {
    if ((error as { code?: string }).code === "ELOOP") throw invalidFixture("source must be a real regular file")
    throw invalidFixture("source is unavailable")
  }
  try {
    const identity = await checkedFixtureDescriptor(await handle.stat(), destinationDatabasePath)
    return { handle, identity }
  } catch (error) {
    await handle.close().catch(() => undefined)
    throw error
  }
}

async function readDescriptorBytes(handle: FixtureDescriptor["handle"], expectedSize: number): Promise<Buffer> {
  const buffer = Buffer.allocUnsafe(64 * 1024)
  const chunks: Buffer[] = []
  let position = 0
  let total = 0
  for (;;) {
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, position)
    if (bytesRead === 0) break
    total += bytesRead
    if (total > expectedSize) throw invalidFixture("changed while reading")
    position += bytesRead
    chunks.push(Buffer.from(buffer.subarray(0, bytesRead)))
  }
  if (total !== expectedSize) throw invalidFixture("changed while reading")
  return Buffer.concat(chunks, total)
}

async function readFixtureDescriptor(path: string, destinationDatabasePath: string): Promise<Buffer> {
  await verifyParentDirectory(path)
  await verifyNoFixtureSidecars(path)
  const descriptor = await openFixtureDescriptor(path, destinationDatabasePath)
  try {
    if (legacyFixtureOpenHook) await legacyFixtureOpenHook(path)
    const bytes = await readDescriptorBytes(descriptor.handle, descriptor.identity.size)
    const after = fileIdentity(await descriptor.handle.stat())
    if (!sameFixtureFile(descriptor.identity, after)) throw invalidFixture("changed while reading")
    return bytes
  } finally {
    await descriptor.handle.close().catch(() => undefined)
  }
}

async function stageFixtureCopy(bytes: Buffer): Promise<{ directory: string; path: string }> {
  // Normal exits and errors remove this private 0600 copy in finally; a hard kill
  // during fixture staging/validation can leave one under os.tmpdir for operator cleanup.
  const directory = await mkdtemp(join(tmpdir(), "standalone-legacy-import-"))
  try {
    const path = join(directory, "legacy.sqlite")
    await writeFile(path, bytes, { mode: 0o600, flag: "wx" })
    const info = await lstat(path)
    if (!info.isFile() || info.uid !== process.getuid?.() || (info.mode & 0o077) !== 0 || info.nlink !== 1) {
      throw invalidFixture("copy staging is unsafe")
    }
    return { directory, path }
  } catch (error) {
    await rm(directory, { recursive: true, force: true })
    throw error
  }
}

function validateFixtureMode(db: Database): void {
  const mode = db.query("PRAGMA journal_mode").get() as { journal_mode?: unknown } | undefined
  if (mode?.journal_mode !== "delete") throw invalidFixture("journal mode is unsupported")
  const integrity = db.query("PRAGMA quick_check").get() as { quick_check?: unknown } | undefined
  if (integrity?.quick_check !== "ok") throw invalidFixture("integrity check failed")
}

function validateFixtureColumns(db: Database): void {
  const columns = db.query("PRAGMA table_xinfo(kv)").all() as Array<Record<string, unknown>>
  const schema = columns.map(column => [column.name, column.type, column.notnull, column.pk, column.hidden].join(":")).join("|")
  if (schema !== "key:TEXT:1:1:0|value:TEXT:1:0:0" && schema !== "key:TEXT:0:1:0|value:TEXT:1:0:0") {
    throw invalidFixture("schema is unsupported")
  }
}

function validateFixtureObjects(db: Database): void {
  const objects = db.query("SELECT type, name FROM sqlite_master WHERE name NOT GLOB 'sqlite_*' LIMIT 2").all() as Array<Record<string, unknown>>
  if (objects.length !== 1 || objects[0]?.type !== "table" || objects[0]?.name !== "kv") {
    throw invalidFixture("contains unexpected schema objects")
  }
}

function validateFixtureSchema(db: Database): void {
  validateFixtureMode(db)
  validateFixtureColumns(db)
  assertBinaryKeyCollation(db, () => invalidFixture("key collation is unsupported"))
  validateFixtureObjects(db)
}

function fixtureRowCount(db: Database): number {
  const row = db.query("SELECT count(*) AS count FROM kv").get() as { count?: unknown } | undefined
  const count = row?.count
  if (typeof count !== "number" || !Number.isSafeInteger(count) || count < 0 || count > STANDALONE_LEGACY_MAX_ROWS) {
    throw invalidFixture("row count is unsupported")
  }
  return count
}

function isValidJSON(value: string): boolean {
  try { JSON.parse(value); return true } catch { return false }
}

function checkedFixtureRow(key: unknown, value: unknown, total: number): { row: LegacyFixtureRow; total: number } {
  if (typeof key !== "string" || typeof value !== "string") throw invalidFixture("contains malformed rows")
  if (key.length < 1 || key.length > STANDALONE_LEGACY_MAX_KEY_LENGTH || key.includes("\0")) {
    throw invalidFixture("contains invalid keys")
  }
  if (hasReservedLedgerPrefix(key)) throw invalidFixture("contains reserved keys")
  if (!isValidJSON(value)) throw invalidFixture("contains malformed JSON")
  const valueBytes = Buffer.byteLength(value, "utf8")
  if (valueBytes > STANDALONE_LEGACY_MAX_VALUE_BYTES) throw invalidFixture("contains an oversized value")
  const next = total + Buffer.byteLength(key, "utf8") + valueBytes
  if (next > STANDALONE_LEGACY_MAX_TOTAL_BYTES) throw invalidFixture("is too large")
  return { row: { key, value }, total: next }
}

function readFixtureRows(db: Database, count: number): { rows: LegacyFixtureRow[]; totalBytes: number } {
  const rawRows = db.query("SELECT key, value FROM kv ORDER BY key COLLATE BINARY LIMIT ?").all(count) as Array<{ key: unknown; value: unknown }>
  if (rawRows.length !== count) throw invalidFixture("changed while reading")
  const rows: LegacyFixtureRow[] = []
  let totalBytes = 0
  for (const raw of rawRows) {
    const checked = checkedFixtureRow(raw.key, raw.value, totalBytes)
    rows.push(checked.row)
    totalBytes = checked.total
  }
  return { rows, totalBytes }
}

function fixtureDatabaseFailure(error: unknown): Error {
  if (error instanceof Error && error.message.startsWith("Standalone ledger legacy fixture ")) return error
  return new Error("Standalone ledger legacy fixture is not a valid SQLite database", { cause: error })
}

export async function readLegacyFixture(
  sourcePath: unknown,
  fixtureVersion: unknown,
  destinationDatabasePath: string,
): Promise<LegacyFixtureSource> {
  if (fixtureVersion !== STANDALONE_LEGACY_FIXTURE_VERSION) {
    throw new Error("Standalone ledger legacy fixture version is unsupported")
  }
  const path = checkedSourcePath(sourcePath, destinationDatabasePath)
  const bytes = await readFixtureDescriptor(path, destinationDatabasePath)
  const staging = await stageFixtureCopy(bytes)
  try {
    let db: Database
    try {
      db = new Database(staging.path, { readonly: true, create: false })
    } catch (error) {
      throw fixtureDatabaseFailure(error)
    }
    try {
      db.exec("PRAGMA trusted_schema = OFF;")
      validateFixtureSchema(db)
      const count = fixtureRowCount(db)
      const read = readFixtureRows(db, count)
      return { rows: read.rows, digest: legacyFixtureDigest(read.rows), totalBytes: read.totalBytes }
    } catch (error) {
      throw fixtureDatabaseFailure(error)
    } finally {
      db.close()
    }
  } finally {
    await rm(staging.directory, { recursive: true, force: true })
  }
}

export function ledgerSchemaVersion(): number {
  return STANDALONE_LEDGER_SCHEMA_VERSION
}

export function replayLegacyImport(
  record: { readonly fixtureVersion: number; readonly digest: string; readonly rowCount: number },
  source: LegacyFixtureSource,
  destinationRows: readonly LegacyFixtureRow[],
): boolean {
  if (record.fixtureVersion !== STANDALONE_LEGACY_FIXTURE_VERSION || record.digest !== source.digest || record.rowCount !== source.rows.length) {
    throw new Error("Standalone ledger already contains a different legacy import")
  }
  if (!sameLegacyRows(destinationRows, source.rows)) {
    throw new Error("Standalone ledger legacy import destination does not match the source")
  }
  return true
}
