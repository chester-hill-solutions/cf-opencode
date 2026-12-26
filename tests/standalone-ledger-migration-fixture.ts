import { Database } from "bun:sqlite"
import { existsSync, readFileSync } from "node:fs"
import { chmod, lstat, mkdir, mkdtemp, readFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { pathToFileURL } from "node:url"
import { OWNER_PREFIX } from "../scripts/standalone-ledger-owner"
import {
  STANDALONE_LEDGER_MIGRATION_PREFIX,
} from "../scripts/standalone-ledger-schema"
import {
  openStandaloneWorkspaceLedger,
  provisionStandaloneWorkspaceLedger,
  type StandaloneLedgerMigration,
} from "../scripts/standalone-workspace-ledger"

export const LEDGER_NAME = "workspace-tools.sqlite"
export const MIGRATION_KEY = STANDALONE_LEDGER_MIGRATION_PREFIX + "0001-schema-metadata"
export const DIGEST_A = "a".repeat(64)
export const DIGEST_B = "b".repeat(64)
// Pinned SHA-256 of the canonical legacy fixture digest for sourceRows.
export const SOURCE_DIGEST = "d91b6182403e026a0e09757525033d646a8c934039f9d90ab84c69185181d3ed"
const moduleURL = pathToFileURL(join(import.meta.dir, "../scripts/standalone-workspace-ledger.ts")).href

export type RawRow = { key: string; value: string }
export type FixtureInput = readonly (readonly [string, string])[]

export const sourceRows: FixtureInput = [
  ["state", '{"status":"held","null":null,"z":1,"a":"é/☃"}'],
  ["wake", '{"token":"token-1","at":123}'],
  ["bytes", '{"base64":"AAEC/w=="}'],
  ["literal %_*", '{"wildcard":true}'],
  ["spaced", '{ "status" : "held" }'],
]

export async function privateDirectory(): Promise<string> {
  return mkdtemp(join(tmpdir(), "standalone-ledger-migration-"))
}

export async function rawQuery(databasePath: string, sql: string, ...params: Array<string | number>): Promise<RawRow[]> {
  const db = new Database(databasePath, { readonly: true })
  try {
    return db.query(sql).all(...params) as RawRow[]
  } finally {
    db.close()
  }
}

export async function rawExec(databasePath: string, sql: string, ...params: Array<string | number>): Promise<void> {
  const db = new Database(databasePath)
  try {
    db.query(sql).run(...params)
  } finally {
    db.close()
  }
}

export function userRows(databasePath: string): Promise<RawRow[]> {
  return rawQuery(databasePath, "SELECT key, value FROM kv WHERE substr(key, 1, ?) != ? ORDER BY key",
    OWNER_PREFIX.length, OWNER_PREFIX)
}

export function metadataRows(databasePath: string): Promise<RawRow[]> {
  return rawQuery(databasePath, "SELECT key, value FROM kv WHERE substr(key, 1, ?) = ? ORDER BY key",
    OWNER_PREFIX.length, OWNER_PREFIX)
}

export function metadataMap(rows: RawRow[]): Map<string, string> {
  return new Map(rows.map(row => [row.key, row.value]))
}

export async function writeFixture(path: string, rows: FixtureInput, extraSQL = ""): Promise<string> {
  const db = new Database(path)
  try {
    db.exec("CREATE TABLE kv (key TEXT PRIMARY KEY NOT NULL, value TEXT NOT NULL)" + extraSQL)
    const insert = db.query("INSERT INTO kv(key,value) VALUES(?,?)")
    db.exec("BEGIN")
    for (const [key, value] of rows) insert.run(key, value)
    db.exec("COMMIT")
  } finally {
    db.close()
  }
  await chmod(path, 0o600)
  return path
}

export async function writeCustomFixture(path: string, createSQL: string, rows: FixtureInput): Promise<string> {
  const db = new Database(path)
  try {
    db.exec(createSQL)
    const insert = db.query("INSERT INTO kv(key,value) VALUES(?,?)")
    db.exec("BEGIN")
    for (const [key, value] of rows) insert.run(key, value)
    db.exec("COMMIT")
  } finally {
    db.close()
  }
  await chmod(path, 0o600)
  return path
}

export async function fixtureIn(parent: string, name: string, rows: FixtureInput, extraSQL = ""): Promise<string> {
  const directory = join(parent, name)
  await mkdir(directory, { mode: 0o700 })
  return writeFixture(join(directory, "legacy.sqlite"), rows, extraSQL)
}

export async function fixtureWithSchema(parent: string, name: string, createSQL: string, rows: FixtureInput): Promise<string> {
  const directory = join(parent, name)
  await mkdir(directory, { mode: 0o700 })
  return writeCustomFixture(join(directory, "legacy.sqlite"), createSQL, rows)
}

export async function legacyLedger(parent: string, name: string, rows: FixtureInput = []): Promise<{ directory: string; databasePath: string }> {
  const directory = join(parent, name)
  await mkdir(directory, { mode: 0o700 })
  const databasePath = join(directory, LEDGER_NAME)
  await writeFixture(databasePath, rows)
  return { directory, databasePath }
}

export async function legacyLedgerSchema(
  parent: string, name: string, createSQL: string, rows: FixtureInput = [],
): Promise<{ directory: string; databasePath: string }> {
  const directory = join(parent, name)
  await mkdir(directory, { mode: 0o700 })
  const databasePath = join(directory, LEDGER_NAME)
  await writeCustomFixture(databasePath, createSQL, rows)
  return { directory, databasePath }
}

export async function provisionedLedger(parent: string, name: string): Promise<{ directory: string; databasePath: string }> {
  const directory = join(parent, name)
  await mkdir(directory, { mode: 0o700 })
  await provisionStandaloneWorkspaceLedger(directory)
  return { directory, databasePath: join(directory, LEDGER_NAME) }
}

export async function seededLedger(parent: string, name: string): Promise<{ directory: string; databasePath: string }> {
  const seeded = await provisionedLedger(parent, name)
  const opened = await openStandaloneWorkspaceLedger(seeded.directory)
  try {
    await opened.transaction(tx => tx.put("state", { status: "held" }))
  } finally {
    await opened.close()
  }
  return seeded
}

export async function expectOpenRejectsUnchanged(directory: string, databasePath: string, pattern: RegExp): Promise<void> {
  const { expect } = await import("bun:test")
  const before = await readFile(databasePath)
  const modeBefore = (await lstat(databasePath)).mode
  await expect(openStandaloneWorkspaceLedger(directory)).rejects.toThrow(pattern)
  expect((await readFile(databasePath)).equals(before)).toBe(true)
  expect((await lstat(databasePath)).mode).toBe(modeBefore)
}

export async function expectImportRejected(
  directory: string, sourcePath: string, fixtureVersion: number, pattern: RegExp,
): Promise<void> {
  await mkdir(directory, { mode: 0o700 })
  await provisionStandaloneWorkspaceLedger(directory)
  const databasePath = join(directory, LEDGER_NAME)
  const opened = await openStandaloneWorkspaceLedger(directory)
  try {
    const { expect } = await import("bun:test")
    const before = await readFile(databasePath)
    await expect(opened.importLegacyFixture({ sourcePath, fixtureVersion })).rejects.toThrow(pattern)
    expect((await readFile(databasePath)).equals(before)).toBe(true)
  } finally {
    await opened.close()
  }
}

export async function waitForFile(path: string, timeoutMs = 15_000): Promise<string> {
  const deadline = performance.now() + timeoutMs
  while (performance.now() < deadline) {
    if (existsSync(path)) return readFileSync(path, "utf8")
    await Bun.sleep(20)
  }
  throw new Error("migration child did not publish readiness")
}

export function testSteps(): StandaloneLedgerMigration[] {
  return [
    {
      id: "0001-test-a",
      digest: DIGEST_A,
      async apply(tx) {
        await tx.put("migrated/a", { step: 1 })
        await tx.put("wake/a", "a")
      },
    },
    {
      id: "0002-test-b",
      digest: DIGEST_B,
      async apply(tx) {
        await tx.put("migrated/b", { step: 2 })
      },
    },
  ]
}

export function failingStep(steps: StandaloneLedgerMigration[]): StandaloneLedgerMigration[] {
  const first = steps[0]
  const second = steps[1]
  if (!first || !second) throw new Error("test steps are missing")
  return [first, {
    id: second.id,
    digest: second.digest,
    async apply(tx) {
      await tx.put("migrated/b-partial", { step: 2 })
      throw new Error("injected migration step failure")
    },
  }]
}

export function childMigrationSource(directory: string, readyPath: string): string {
  return `
    import { writeFileSync } from "node:fs"
    const ledger = await import(${JSON.stringify(moduleURL)})
    ledger.setStandaloneLedgerMigrationStepsForTests([{
      id: "0001-child-migration",
      digest: "${DIGEST_A}",
      async apply(tx) {
        await tx.put("child/state", { status: "staged" })
        await tx.put("child/wake", "staged")
        writeFileSync(${JSON.stringify(readyPath)}, "staged", { mode: 0o600 })
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 30000)
        throw new Error("observer did not terminate the child")
      },
    }])
    const opened = await ledger.openStandaloneWorkspaceLedger(${JSON.stringify(directory)})
    try { await opened.migrate() } finally { await opened.close() }
  `
}
