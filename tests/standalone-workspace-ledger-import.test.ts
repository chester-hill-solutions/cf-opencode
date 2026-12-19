import { Database } from "bun:sqlite"
import { afterEach, expect, test } from "bun:test"
import { chmod, link, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { OWNER_PREFIX } from "../scripts/standalone-ledger-owner"
import {
  STANDALONE_LEGACY_MAX_KEY_LENGTH,
  STANDALONE_LEGACY_MAX_ROWS,
  STANDALONE_LEGACY_MAX_VALUE_BYTES,
  STANDALONE_LEDGER_IMPORT_KEY,
  STANDALONE_LEDGER_SCHEMA_KEY,
} from "../scripts/standalone-ledger-schema"
import {
  openStandaloneWorkspaceLedger,
  setStandaloneLedgerBarrierHooksForTests,
  StandaloneLedgerCommitUncertainError,
  legacyFixtureDigest,
  type LegacyFixtureRow,
} from "../scripts/standalone-workspace-ledger"
import {
  DIGEST_B,
  MIGRATION_KEY,
  expectImportRejected,
  fixtureIn,
  legacyLedger,
  metadataMap,
  metadataRows,
  privateDirectory,
  provisionedLedger,
  rawExec,
  seededLedger,
  sourceRows,
  userRows,
  writeFixture,
} from "./standalone-ledger-migration-fixture"

afterEach(() => {
  setStandaloneLedgerBarrierHooksForTests(undefined)
})

test("legacy fixture import is explicit, exact, versioned and idempotent", async () => {
  const parent = await privateDirectory()
  try {
    const sourcePath = await fixtureIn(parent, "source", sourceRows)
    const sourceBefore = await readFile(sourcePath)
    const expectedDigest = legacyFixtureDigest(sourceRows.map(([key, value]): LegacyFixtureRow => ({ key, value })))
    const destination = await provisionedLedger(parent, "destination")
    const opened = await openStandaloneWorkspaceLedger(destination.directory)
    try {
      const result = await opened.importLegacyFixture({ sourcePath, fixtureVersion: 1, expectedDigest })
      expect(result).toMatchObject({
        fixtureVersion: 1, digest: expectedDigest, rowCount: sourceRows.length,
        imported: sourceRows.length, skipped: false, schemaVersion: 1,
      })
      expect(await userRows(destination.databasePath)).toEqual(
        [...sourceRows].map(([key, value]) => ({ key, value })).sort((left, right) =>
          Buffer.compare(Buffer.from(left.key), Buffer.from(right.key))),
      )
      const metadata = metadataMap(await metadataRows(destination.databasePath))
      expect(metadata.get(STANDALONE_LEDGER_SCHEMA_KEY)).toBe('{"schemaVersion":1}')
      expect(JSON.parse(metadata.get(STANDALONE_LEDGER_IMPORT_KEY) ?? "null")).toMatchObject({
        fixtureVersion: 1, digest: expectedDigest, rowCount: sourceRows.length,
      })
      expect(await opened.transaction(tx => tx.get("spaced"))).toEqual({ status: "held" })
      expect(metadata.has(MIGRATION_KEY)).toBe(false)

      const replay = await opened.importLegacyFixture({ sourcePath, fixtureVersion: 1, expectedDigest })
      expect(replay).toMatchObject({ skipped: true, imported: 0, digest: expectedDigest, rowCount: sourceRows.length })
      expect(metadataMap(await metadataRows(destination.databasePath)).get(STANDALONE_LEDGER_IMPORT_KEY))
        .toBe(metadata.get(STANDALONE_LEDGER_IMPORT_KEY))
    } finally {
      await opened.close()
    }
    expect((await readFile(sourcePath)).equals(sourceBefore)).toBe(true)

    const legacyDestination = await legacyLedger(parent, "legacy-destination")
    const legacyOpened = await openStandaloneWorkspaceLedger(legacyDestination.directory)
    try {
      const imported = await legacyOpened.importLegacyFixture({ sourcePath, fixtureVersion: 1 })
      expect(imported).toMatchObject({ imported: sourceRows.length, skipped: false })
      expect(await legacyOpened.transaction(tx => tx.get("state"))).toMatchObject({ status: "held" })
      const metadata = metadataMap(await metadataRows(legacyDestination.databasePath))
      expect(metadata.get(STANDALONE_LEDGER_SCHEMA_KEY)).toBe('{"schemaVersion":1}')
      expect(metadata.has(STANDALONE_LEDGER_IMPORT_KEY)).toBe(true)
      expect(metadata.has(OWNER_PREFIX + "owner")).toBe(true)
    } finally {
      await legacyOpened.close()
    }
    const verified = await openStandaloneWorkspaceLedger(legacyDestination.directory)
    try {
      expect(await userRows(legacyDestination.databasePath)).toEqual(await userRows(destination.databasePath))
      expect(await verified.transaction(tx => tx.get("wake"))).toEqual({ token: "token-1", at: 123 })
    } finally {
      await verified.close()
    }
  } finally {
    await rm(parent, { recursive: true, force: true })
  }
}, 30_000)

test("legacy import refuses overwrite, newer data, conflicts and digest mismatches", async () => {
  const parent = await privateDirectory()
  try {
    const sourceA = await fixtureIn(parent, "source-a", sourceRows)
    const sourceB = await fixtureIn(parent, "source-b", [["state", '{"status":"different"}']])
    const digestA = legacyFixtureDigest(sourceRows.map(([key, value]): LegacyFixtureRow => ({ key, value })))

    const destination = await provisionedLedger(parent, "destination")
    const opened = await openStandaloneWorkspaceLedger(destination.directory)
    try {
      await expect(opened.importLegacyFixture({ sourcePath: sourceA, fixtureVersion: 1, expectedDigest: DIGEST_B }))
        .rejects.toThrow(/digest mismatch/)
      await expect(opened.importLegacyFixture({ sourcePath: sourceA, fixtureVersion: 1, expectedDigest: "not-a-digest" }))
        .rejects.toThrow(/expected digest is invalid/)
      const [first, second] = await Promise.all([
        opened.importLegacyFixture({ sourcePath: sourceA, fixtureVersion: 1 }),
        opened.importLegacyFixture({ sourcePath: sourceA, fixtureVersion: 1 }),
      ])
      expect([first.skipped, second.skipped].sort()).toEqual([false, true])
      expect([first.imported, second.imported].sort()).toEqual([0, sourceRows.length])
      expect(first.digest).toBe(digestA)
      const rowsAfter = await userRows(destination.databasePath)
      const metadataAfter = metadataMap(await metadataRows(destination.databasePath))
      await expect(opened.importLegacyFixture({ sourcePath: sourceB, fixtureVersion: 1 }))
        .rejects.toThrow(/already contains a different legacy import/)
      expect(await userRows(destination.databasePath)).toEqual(rowsAfter)
      expect(metadataMap(await metadataRows(destination.databasePath))).toEqual(metadataAfter)
    } finally {
      await opened.close()
    }

    const tamperedBefore = await readFile(destination.databasePath)
    await rawExec(destination.databasePath, "UPDATE kv SET value = ? WHERE key = ?", '{"status":"tampered"}', "state")
    const tamperedBytes = await readFile(destination.databasePath)
    const tampered = await openStandaloneWorkspaceLedger(destination.directory)
    try {
      await expect(tampered.importLegacyFixture({ sourcePath: sourceA, fixtureVersion: 1 }))
        .rejects.toThrow(/destination does not match the source/)
      expect((await readFile(destination.databasePath)).equals(tamperedBytes)).toBe(true)
    } finally {
      await tampered.close()
    }
    expect(tamperedBytes.equals(tamperedBefore)).toBe(false)

    const occupied = await seededLedger(parent, "occupied")
    const occupiedOpened = await openStandaloneWorkspaceLedger(occupied.directory)
    try {
      const before = await readFile(occupied.databasePath)
      await expect(occupiedOpened.importLegacyFixture({ sourcePath: sourceA, fixtureVersion: 1 }))
        .rejects.toThrow(/requires an empty destination/)
      expect((await readFile(occupied.databasePath)).equals(before)).toBe(true)
      expect(await occupiedOpened.transaction(tx => tx.get("state"))).toEqual({ status: "held" })
    } finally {
      await occupiedOpened.close()
    }
  } finally {
    await rm(parent, { recursive: true, force: true })
  }
}, 30_000)

test("legacy fixture validation refuses wrong paths, symlinks, malformed and oversized sources", async () => {
  const parent = await privateDirectory()
  try {
    const sourceDir = join(parent, "source-dir")
    await mkdir(sourceDir, { mode: 0o700 })
    const validSource = await writeFixture(join(sourceDir, "legacy.sqlite"), sourceRows)
    await expectImportRejected(join(parent, "relative"), "legacy.sqlite", 1, /must be an absolute path/)
    await expectImportRejected(join(parent, "missing"), join(parent, "missing.sqlite"), 1, /source is unavailable/)
    await expectImportRejected(join(parent, "directory"), sourceDir, 1, /real regular file/)
    await expectImportRejected(join(parent, "unnormalized"), sourceDir + "/./legacy.sqlite", 1, /must be normalized/)
    await expectImportRejected(join(parent, "future-version"), validSource, 2, /version is unsupported/)

    const symlinkPath = join(sourceDir, "link.sqlite")
    await symlink(validSource, symlinkPath)
    await expectImportRejected(join(parent, "symlink"), symlinkPath, 1, /real regular file/)

    const hardlinkPath = join(sourceDir, "hardlink.sqlite")
    await link(validSource, hardlinkPath)
    try {
      await expectImportRejected(join(parent, "hardlink"), hardlinkPath, 1, /private, owned, unaliased file/)
    } finally {
      await rm(hardlinkPath)
    }

    const exposedDir = join(parent, "exposed-dir")
    await mkdir(exposedDir, { mode: 0o700 })
    const exposed = await writeFixture(join(exposedDir, "legacy.sqlite"), sourceRows)
    await chmod(exposed, 0o644)
    await expectImportRejected(join(parent, "exposed"), exposed, 1, /private, owned, unaliased file/)

    const extraTable = await fixtureIn(parent, "extra-table", sourceRows, "; CREATE TABLE extra(value TEXT)")
    await expectImportRejected(join(parent, "extra-table-dest"), extraTable, 1, /unexpected schema objects/)
    const malformedJSON = await fixtureIn(parent, "malformed-json", [["bad", "not-json"]])
    await expectImportRejected(join(parent, "malformed-json-dest"), malformedJSON, 1, /malformed JSON/)
    const reserved = await fixtureIn(parent, "reserved", [[OWNER_PREFIX + "owner", "1"]])
    await expectImportRejected(join(parent, "reserved-dest"), reserved, 1, /reserved keys/)
    const emptyKey = await fixtureIn(parent, "empty-key", [["", "1"]])
    await expectImportRejected(join(parent, "empty-key-dest"), emptyKey, 1, /invalid keys/)
    const nulKey = await fixtureIn(parent, "nul-key", [["bad\0key", "1"]])
    await expectImportRejected(join(parent, "nul-key-dest"), nulKey, 1, /invalid keys/)
    const longKey = await fixtureIn(parent, "long-key", [["k".repeat(STANDALONE_LEGACY_MAX_KEY_LENGTH + 1), "1"]])
    await expectImportRejected(join(parent, "long-key-dest"), longKey, 1, /invalid keys/)
    const bigValue = await fixtureIn(parent, "big-value", [["big", JSON.stringify("x".repeat(STANDALONE_LEGACY_MAX_VALUE_BYTES))]])
    await expectImportRejected(join(parent, "big-value-dest"), bigValue, 1, /oversized value/)
    const tooMany = await fixtureIn(parent, "too-many",
      Array.from({ length: STANDALONE_LEGACY_MAX_ROWS + 1 }, (_, index) => [`r${index}`, "1"] as const))
    await expectImportRejected(join(parent, "too-many-dest"), tooMany, 1, /row count is unsupported/)

    const sidecarDir = join(parent, "sidecar-dir")
    await mkdir(sidecarDir, { mode: 0o700 })
    const sidecarSource = await writeFixture(join(sidecarDir, "legacy.sqlite"), sourceRows)
    const sidecar = sidecarSource + "-journal"
    await writeFile(sidecar, "preserve", { mode: 0o600 })
    await expectImportRejected(join(parent, "sidecar-dest"), sidecarSource, 1, /must not have SQLite sidecars/)
    expect(await readFile(sidecar, "utf8")).toBe("preserve")

    const invalidFile = join(parent, "not-sqlite.sqlite")
    await writeFile(invalidFile, "not a database", { mode: 0o600 })
    await expectImportRejected(join(parent, "invalid-file"), invalidFile, 1, /not a valid SQLite database/)

    const selfDestination = await provisionedLedger(parent, "self-destination")
    const selfOpened = await openStandaloneWorkspaceLedger(selfDestination.directory)
    try {
      await expect(selfOpened.importLegacyFixture({ sourcePath: selfDestination.databasePath, fixtureVersion: 1 }))
        .rejects.toThrow(/must not be the ledger database/)
    } finally {
      await selfOpened.close()
    }
  } finally {
    await rm(parent, { recursive: true, force: true })
  }
}, 60_000)

test("failed legacy import transactions roll back completely and replay imports once", async () => {
  const parent = await privateDirectory()
  try {
    const sourcePath = await fixtureIn(parent, "source", sourceRows)
    const destination = await provisionedLedger(parent, "destination")
    const opened = await openStandaloneWorkspaceLedger(destination.directory)
    try {
      setStandaloneLedgerBarrierHooksForTests({
        beforeCommit() { throw new Error("injected import commit failure") },
      })
      await expect(opened.importLegacyFixture({ sourcePath, fixtureVersion: 1 }))
        .rejects.toThrow("injected import commit failure")
      setStandaloneLedgerBarrierHooksForTests(undefined)
      expect(await userRows(destination.databasePath)).toEqual([])
      expect(metadataMap(await metadataRows(destination.databasePath)).has(STANDALONE_LEDGER_IMPORT_KEY)).toBe(false)
      const result = await opened.importLegacyFixture({ sourcePath, fixtureVersion: 1 })
      expect(result).toMatchObject({ imported: sourceRows.length, skipped: false })
    } finally {
      await opened.close()
    }

    const triggerDestination = await provisionedLedger(parent, "trigger-destination")
    const triggerOpened = await openStandaloneWorkspaceLedger(triggerDestination.directory)
    try {
      const triggerDb = new Database(triggerDestination.databasePath)
      try {
        triggerDb.exec(`CREATE TRIGGER abort_import BEFORE INSERT ON kv WHEN NEW.key = 'wake'
          BEGIN SELECT RAISE(ROLLBACK, 'injected import trigger'); END`)
      } finally {
        triggerDb.close()
      }
      await expect(triggerOpened.importLegacyFixture({ sourcePath, fixtureVersion: 1 }))
        .rejects.toThrow("injected import trigger")
      expect(await userRows(triggerDestination.databasePath)).toEqual([])
      expect(metadataMap(await metadataRows(triggerDestination.databasePath)).has(STANDALONE_LEDGER_IMPORT_KEY)).toBe(false)
      await rawExec(triggerDestination.databasePath, "DROP TRIGGER abort_import")
      expect((await triggerOpened.importLegacyFixture({ sourcePath, fixtureVersion: 1 })).imported).toBe(sourceRows.length)
      expect((await triggerOpened.importLegacyFixture({ sourcePath, fixtureVersion: 1 })).skipped).toBe(true)
      expect(await userRows(triggerDestination.databasePath)).toEqual(await userRows(destination.databasePath))
    } finally {
      await triggerOpened.close()
    }
  } finally {
    await rm(parent, { recursive: true, force: true })
  }
}, 30_000)

test("post-commit barrier failure during legacy import poisons the handle without partial rows", async () => {
  const parent = await privateDirectory()
  try {
    const sourcePath = await fixtureIn(parent, "source", sourceRows)
    const destination = await provisionedLedger(parent, "destination")
    const opened = await openStandaloneWorkspaceLedger(destination.directory)
    setStandaloneLedgerBarrierHooksForTests({
      directorySync(context, sync) {
        if (context.phase === "transaction") throw new Error("injected import directory failure")
        sync()
      },
    })
    try {
      const error = await opened.importLegacyFixture({ sourcePath, fixtureVersion: 1 })
        .then(() => undefined, (failure: unknown) => failure)
      expect(error).toBeInstanceOf(StandaloneLedgerCommitUncertainError)
      expect((error as StandaloneLedgerCommitUncertainError).code).toBe("STANDALONE_LEDGER_COMMIT_UNCERTAIN")
      await expect(opened.importLegacyFixture({ sourcePath, fixtureVersion: 1 }))
        .rejects.toBeInstanceOf(StandaloneLedgerCommitUncertainError)
    } finally {
      await opened.close()
    }
    setStandaloneLedgerBarrierHooksForTests(undefined)
    const reopened = await openStandaloneWorkspaceLedger(destination.directory)
    try {
      expect(await userRows(destination.databasePath)).toEqual(
        [...sourceRows].map(([key, value]) => ({ key, value })).sort((left, right) =>
          Buffer.compare(Buffer.from(left.key), Buffer.from(right.key))))
      const metadata = metadataMap(await metadataRows(destination.databasePath))
      expect(metadata.has(STANDALONE_LEDGER_IMPORT_KEY)).toBe(true)
      const replay = await reopened.importLegacyFixture({ sourcePath, fixtureVersion: 1 })
      expect(replay).toMatchObject({ skipped: true, imported: 0 })
      expect((await userRows(destination.databasePath)).length).toBe(sourceRows.length)
    } finally {
      await reopened.close()
    }
  } finally {
    await rm(parent, { recursive: true, force: true })
  }
}, 30_000)

