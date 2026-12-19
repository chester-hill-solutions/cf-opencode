import type { Database } from "bun:sqlite"
import { OWNER_KEY, OWNER_PREFIX } from "./standalone-ledger-owner"

export const STANDALONE_LEDGER_SCHEMA_VERSION = 1
export const STANDALONE_LEDGER_SCHEMA_KEY = OWNER_PREFIX + "schema"
export const STANDALONE_LEDGER_MIGRATION_PREFIX = OWNER_PREFIX + "migration:"
export const STANDALONE_LEDGER_IMPORT_KEY = OWNER_PREFIX + "import"

export const STANDALONE_LEGACY_FIXTURE_VERSION = 1
export const STANDALONE_LEGACY_MAX_ROWS = 10_000
export const STANDALONE_LEGACY_MAX_KEY_LENGTH = 4096
export const STANDALONE_LEGACY_MAX_VALUE_BYTES = 256 * 1024
export const STANDALONE_LEGACY_MAX_TOTAL_BYTES = 8 * 1024 * 1024
export const STANDALONE_LEGACY_MAX_FILE_BYTES = 16 * 1024 * 1024

export interface StandaloneLedgerSchemaRecord {
  readonly schemaVersion: typeof STANDALONE_LEDGER_SCHEMA_VERSION
}

export interface StandaloneLedgerMigrationReceipt {
  readonly migrationID: string
  readonly digest: string
  readonly appliedAt: number
}

export interface StandaloneLedgerImportRecord {
  readonly fixtureVersion: number
  readonly digest: string
  readonly rowCount: number
  readonly importedAt: number
}

export interface StandaloneLedgerMetadata {
  readonly schema?: StandaloneLedgerSchemaRecord
  readonly migrations: ReadonlyMap<string, StandaloneLedgerMigrationReceipt>
  readonly legacyImport?: StandaloneLedgerImportRecord
}

const DIGEST = /^[0-9a-f]{64}$/
const MIGRATION_ID = /^[a-z0-9][a-z0-9._-]{0,63}$/

export function isDigest(value: unknown): value is string {
  return typeof value === "string" && DIGEST.test(value)
}

export function isMigrationID(value: unknown): value is string {
  return typeof value === "string" && MIGRATION_ID.test(value)
}

export function hasReservedLedgerPrefix(key: string): boolean {
  return key.toLowerCase().startsWith(OWNER_PREFIX.toLowerCase())
}

/** Reject non-BINARY key/index collation so hidden metadata and user keys stay isolated. */
export function assertBinaryKeyCollation(db: Database, unsupported: () => Error): void {
  const indexes = db.query("PRAGMA index_list(kv)").all() as Array<Record<string, unknown>>
  let checkedKey = false
  for (const index of indexes) {
    if (typeof index.name !== "string") throw unsupported()
    const quoted = "'" + index.name.replaceAll("'", "''") + "'"
    const rows = db.query("PRAGMA index_xinfo(" + quoted + ")").all() as Array<Record<string, unknown>>
    for (const row of rows) {
      if (row.coll !== "BINARY") throw unsupported()
      if (row.name === "key") checkedKey = true
    }
  }
  if (!checkedKey) throw unsupported()
}

export function assertKnownMigrationReceipts(metadata: StandaloneLedgerMetadata, allowedIDs: readonly string[]): void {
  const allowed = new Set(allowedIDs)
  for (const id of metadata.migrations.keys()) {
    if (!allowed.has(id)) throw new Error("Standalone ledger contains unknown migration receipt: " + id)
  }
}

function malformed(label: string): Error {
  return new Error("Standalone ledger " + label + " is malformed")
}

function parseObject(raw: unknown, label: string): Record<string, unknown> {
  if (typeof raw !== "string") throw malformed(label)
  let parsed: unknown
  try { parsed = JSON.parse(raw) } catch { throw malformed(label) }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw malformed(label)
  return parsed as Record<string, unknown>
}

function hasExactKeys(value: Record<string, unknown>, keys: string): boolean {
  return Object.keys(value).sort().join(",") === keys
}

export function parseSchemaRecord(raw: unknown): StandaloneLedgerSchemaRecord {
  const value = parseObject(raw, "schema record")
  if (typeof value.schemaVersion === "number" && value.schemaVersion !== STANDALONE_LEDGER_SCHEMA_VERSION) {
    throw new Error("Standalone ledger schema version is unsupported")
  }
  if (!hasExactKeys(value, "schemaVersion") || value.schemaVersion !== STANDALONE_LEDGER_SCHEMA_VERSION) {
    throw malformed("schema record")
  }
  return { schemaVersion: STANDALONE_LEDGER_SCHEMA_VERSION }
}

export function parseMigrationReceipt(raw: unknown, expectedID?: string): StandaloneLedgerMigrationReceipt {
  const value = parseObject(raw, "migration receipt")
  if (!hasExactKeys(value, "appliedAt,digest,migrationID")) throw malformed("migration receipt")
  const { migrationID, digest, appliedAt } = value
  if (!isMigrationID(migrationID) || !isDigest(digest) || expectedID !== undefined && migrationID !== expectedID) {
    throw malformed("migration receipt")
  }
  if (!Number.isSafeInteger(appliedAt) || (appliedAt as number) < 0) throw malformed("migration receipt")
  return { migrationID, digest, appliedAt: appliedAt as number }
}

function checkedImportCount(value: unknown, maximum?: number): value is number {
  if (!Number.isSafeInteger(value) || (value as number) < 0) return false
  return maximum === undefined || (value as number) <= maximum
}

export function parseImportRecord(raw: unknown): StandaloneLedgerImportRecord {
  const value = parseObject(raw, "legacy import record")
  if (typeof value.fixtureVersion === "number" && value.fixtureVersion !== STANDALONE_LEGACY_FIXTURE_VERSION) {
    throw new Error("Standalone ledger legacy import fixture version is unsupported")
  }
  if (!hasExactKeys(value, "digest,fixtureVersion,importedAt,rowCount")) throw malformed("legacy import record")
  const { fixtureVersion, digest, importedAt, rowCount } = value
  if (fixtureVersion !== STANDALONE_LEGACY_FIXTURE_VERSION) throw malformed("legacy import record")
  if (!isDigest(digest)) throw malformed("legacy import record")
  if (!checkedImportCount(importedAt)) throw malformed("legacy import record")
  if (!checkedImportCount(rowCount, STANDALONE_LEGACY_MAX_ROWS)) throw malformed("legacy import record")
  return { fixtureVersion: STANDALONE_LEGACY_FIXTURE_VERSION, digest, rowCount, importedAt }
}

export function isWritableMetadataKey(key: string): boolean {
  if (key === STANDALONE_LEDGER_SCHEMA_KEY || key === STANDALONE_LEDGER_IMPORT_KEY) return true
  return key.startsWith(STANDALONE_LEDGER_MIGRATION_PREFIX) &&
    isMigrationID(key.slice(STANDALONE_LEDGER_MIGRATION_PREFIX.length))
}

type MetadataDraft = {
  schema?: StandaloneLedgerSchemaRecord
  legacyImport?: StandaloneLedgerImportRecord
  migrations: Map<string, StandaloneLedgerMigrationReceipt>
}

function parseMigrationMetadataRow(key: string, raw: unknown, draft: MetadataDraft): void {
  if (!key.startsWith(STANDALONE_LEDGER_MIGRATION_PREFIX)) {
    throw new Error("Standalone ledger contains reserved metadata keys")
  }
  const id = key.slice(STANDALONE_LEDGER_MIGRATION_PREFIX.length)
  if (!isMigrationID(id)) throw new Error("Standalone ledger contains reserved metadata keys")
  draft.migrations.set(id, parseMigrationReceipt(raw, id))
}

function applyMetadataRow(key: unknown, value: unknown, draft: MetadataDraft): void {
  if (typeof key !== "string" || typeof value !== "string") throw malformed("metadata row")
  if (key === OWNER_KEY) return
  if (key === STANDALONE_LEDGER_SCHEMA_KEY) { draft.schema = parseSchemaRecord(value); return }
  if (key === STANDALONE_LEDGER_IMPORT_KEY) { draft.legacyImport = parseImportRecord(value); return }
  parseMigrationMetadataRow(key, value, draft)
}

export function parseLedgerMetadataRows(rows: readonly { key: unknown; value: unknown }[]): StandaloneLedgerMetadata {
  const draft: MetadataDraft = { migrations: new Map() }
  for (const row of rows) applyMetadataRow(row.key, row.value, draft)
  if (draft.schema === undefined && (draft.migrations.size > 0 || draft.legacyImport !== undefined)) {
    throw new Error("Standalone ledger schema metadata is missing")
  }
  return { schema: draft.schema, migrations: draft.migrations, legacyImport: draft.legacyImport }
}

export function readLedgerMetadata(db: Database): StandaloneLedgerMetadata {
  const rows = db.query("SELECT key, value FROM kv WHERE lower(substr(key, 1, ?)) = ? COLLATE BINARY ORDER BY key COLLATE BINARY")
    .all(OWNER_PREFIX.length, OWNER_PREFIX.toLowerCase()) as Array<{ key: unknown; value: unknown }>
  return parseLedgerMetadataRows(rows)
}

export function encodeSchemaRecord(): string {
  return JSON.stringify({ schemaVersion: STANDALONE_LEDGER_SCHEMA_VERSION })
}

export function persistSchemaOnMutation(db: Database, mutated: boolean): void {
  if (!mutated) return
  const row = db.query("SELECT value FROM kv WHERE key = ? COLLATE BINARY").get(STANDALONE_LEDGER_SCHEMA_KEY) as { value: unknown } | null
  if (row) {
    parseSchemaRecord(row.value)
    return
  }
  db.query("INSERT INTO kv(key,value) VALUES(?,?)").run(STANDALONE_LEDGER_SCHEMA_KEY, encodeSchemaRecord())
}
