import { expect, test } from "bun:test"
import type { PGlite } from "@electric-sql/pglite"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { recoverStandaloneHostStorage } from "../../../../scripts/standalone-host-storage"
import { sortLegacyRows } from "../../../../scripts/standalone-ledger-migration"
import { STANDALONE_LEDGER_IMPORT_KEY } from "../../../../scripts/standalone-ledger-schema"
import { openStandaloneWorkspaceLedger, type StandaloneLedgerFence } from "../../../../scripts/standalone-workspace-ledger"
import {
  fixtureIn, metadataMap, metadataRows, provisionedLedger, SOURCE_DIGEST, sourceRows, userRows,
} from "../../../../tests/standalone-ledger-migration-fixture"
import { copiedRows, copy, legacyInput } from "./import-fixture"
import { start } from "./journal/contender"
import { locked } from "./owner"
import { initializePair, other, scope } from "./pair-store"
import { postgresKV } from "./postgres-kv"

type Boundary = "staged" | "committed"

async function interrupt(root: string, store: string, boundary: Boundary) {
  const child = start(root, `${store}:${boundary}`, join(import.meta.dir, "import-fixture.ts"))
  try {
    const event = await child.next()
    expect(event.boundary).toBe(boundary)
    expect(await child.stop()).toBe("SIGKILL")
    return event.owner
  } finally { await child.stop() }
}

async function sqliteSnapshot(path: string, committed: boolean) {
  const expected = sortLegacyRows(sourceRows.map(([key, value]) => ({ key, value })))
  expect(await userRows(path)).toEqual(committed ? expected : [])
  const marker = metadataMap(await metadataRows(path)).get(STANDALONE_LEDGER_IMPORT_KEY)
  if (committed) {
    expect(JSON.parse(marker ?? "null")).toEqual({
      fixtureVersion: 1, digest: SOURCE_DIGEST, rowCount: expected.length, importedAt: expect.any(Number),
    })
  } else expect(marker).toBeUndefined()
  return marker
}

async function sqlite(root: string, boundary: Boundary) {
  const { directory, databasePath } = await provisionedLedger(root, "ledger")
  const stale: StandaloneLedgerFence = await interrupt(root, "SQLite", boundary)
  const input = legacyInput(root)
  const committed = boundary === "committed"
  const current = await openStandaloneWorkspaceLedger(directory, { recovery: true })
  let marker: string | undefined
  try {
    expect(current.fence.generation).toBe(stale.generation + 1)
    marker = await sqliteSnapshot(databasePath, committed)
    await expect(current.importLegacyFixture({ ...input, expectedFence: stale }))
      .rejects.toMatchObject({ code: "STANDALONE_LEDGER_STALE_GENERATION" })
    expect(await sqliteSnapshot(databasePath, committed)).toBe(marker)
  } finally { await current.close() }

  for (const skipped of [committed, true]) {
    const { host, receipt } = await recoverStandaloneHostStorage(directory, input)
    try {
      expect(receipt).toMatchObject({
        fence: host.fence, digest: SOURCE_DIGEST, skipped, imported: skipped ? 0 : sourceRows.length,
      })
      const recovered = await sqliteSnapshot(databasePath, true)
      if (skipped) expect(recovered).toBe(marker)
      marker = recovered
    } finally { await host.close() }
  }
}

async function postgresSnapshot(db: PGlite, committed: boolean) {
  await db.transaction(async tx => {
    expect(await postgresKV(tx, scope).list()).toEqual(committed ? copiedRows : new Map())
    expect(await postgresKV(tx, other).list()).toEqual(new Map())
  })
}

async function postgres(root: string, boundary: Boundary, marker: string) {
  await locked(root, marker, true, async db => {
    await initializePair(db)
    await db.exec("CREATE TABLE revisions(version int PRIMARY KEY); INSERT INTO revisions VALUES (1)")
  })
  const stale: number = await interrupt(root, "PGlite", boundary)
  expect(stale).toBe(1)
  const committed = boundary === "committed"
  const path = join(root, "db")
  const { sourcePath } = legacyInput(root)
  await locked(root, marker, false, async db => {
    const { rows } = await db.query(
      "UPDATE owners SET generation=generation+1 WHERE scope=$1 RETURNING generation", [scope])
    expect(rows).toEqual([{ generation: 2 }])
    await postgresSnapshot(db, committed)
    await expect(copy(db, path, sourcePath, { generation: stale })).rejects.toThrow("stale generation")
    await postgresSnapshot(db, committed)
    expect(await copy(db, path, sourcePath, { generation: 2 })).toBe(committed ? "replayed" : "copied")
    await postgresSnapshot(db, true)
  })
  await locked(root, marker, false, async db => {
    expect(await copy(db, path, sourcePath, { generation: 2 })).toBe("replayed")
    await postgresSnapshot(db, true)
  })
}

for (const boundary of ["staged", "committed"] as const) {
  for (const [store, run] of [["SQLite", sqlite], ["PGlite", postgres]] as const) {
    test.skipIf(process.platform !== "linux")(`${store}: SIGKILL at ${boundary} legacy import before acknowledgement`, async () => {
      const root = await mkdtemp("/tmp/port-journal-")
      try {
        const marker = crypto.randomUUID()
        await writeFile(join(root, "marker"), marker, { flag: "wx", mode: 0o600 })
        await fixtureIn(root, "source", sourceRows)
        await run(root, boundary, marker)
      } finally { await rm(root, { recursive: true, force: true }) }
    }, 60_000)
  }
}
