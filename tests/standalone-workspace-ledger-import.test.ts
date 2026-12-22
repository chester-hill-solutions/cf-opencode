import { Database } from "bun:sqlite"
import { afterEach, expect, test } from "bun:test"
import { chmod, link, mkdir, readFile, rename, rm, symlink, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { openStandaloneHostStorage, recoverStandaloneHostStorage } from "../scripts/standalone-host-storage"
import { OWNER_PREFIX } from "../scripts/standalone-ledger-owner"
import {
  STANDALONE_LEGACY_MAX_KEY_LENGTH,
  STANDALONE_LEGACY_MAX_ROWS,
  STANDALONE_LEGACY_MAX_VALUE_BYTES,
  STANDALONE_LEDGER_IMPORT_KEY,
  STANDALONE_LEDGER_SCHEMA_KEY,
} from "../scripts/standalone-ledger-schema"
import { setLegacyFixtureOpenHookForTests } from "../scripts/standalone-ledger-migration"
import {
  openStandaloneWorkspaceLedger,
  setStandaloneLedgerBarrierHooksForTests,
  StandaloneLedgerCommitUncertainError,
  StandaloneLedgerOwnedError,
  StandaloneLedgerStaleGenerationError,
  legacyFixtureDigest,
  type LegacyFixtureRow,
} from "../scripts/standalone-workspace-ledger"
import {
  DIGEST_B,
  MIGRATION_KEY,
  SOURCE_DIGEST,
  expectImportRejected,
  fixtureIn,
  fixtureWithSchema,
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
  setLegacyFixtureOpenHookForTests(undefined)
})

test("disposable recovery keeps one owner through import, cold replay and fenced scope access", async () => {
  const parent = await privateDirectory()
  try {
    const { directory, databasePath } = await provisionedLedger(parent, "destination")
    const sourcePath = await fixtureIn(parent, "source", sourceRows)
    const fixture = { sourcePath, fixtureVersion: 1, expectedDigest: SOURCE_DIGEST } as const
    const active = await openStandaloneHostStorage(directory)
    try {
      await expect(recoverStandaloneHostStorage(directory, fixture)).rejects.toBeInstanceOf(StandaloneLedgerOwnedError)
      expect(await userRows(databasePath)).toEqual([])
    } finally {
      await active.close()
    }

    let attemptedOpen = false
    setLegacyFixtureOpenHookForTests(async () => {
      attemptedOpen = true
      await expect(openStandaloneHostStorage(directory + "/.")).rejects.toBeInstanceOf(StandaloneLedgerOwnedError)
    })
    const first = await recoverStandaloneHostStorage(directory, fixture)
    setLegacyFixtureOpenHookForTests(undefined)
    try {
      expect(attemptedOpen).toBe(true)
      expect(first.receipt.fence).toBe(first.host.fence)
      expect(first.receipt).toMatchObject({ imported: sourceRows.length, skipped: false, digest: SOURCE_DIGEST })
      await expect(recoverStandaloneHostStorage(directory, fixture)).rejects.toBeInstanceOf(StandaloneLedgerOwnedError)
      expect(await first.host.conversation("synthetic").transaction(tx => tx.list())).toEqual(new Map())
      expect(await userRows(databasePath)).toEqual(await userRows(sourcePath))
    } finally {
      await first.host.close()
    }

    const replay = await recoverStandaloneHostStorage(directory, fixture)
    try {
      expect(replay.receipt).toMatchObject({ skipped: true, imported: 0, digest: SOURCE_DIGEST })
      expect(replay.host.fence.generation).toBe(first.host.fence.generation + 1)
      const scope = replay.host.conversation("synthetic")
      await expect(scope.transaction(tx => tx.put("state", "late"), undefined, first.host.fence))
        .rejects.toBeInstanceOf(StandaloneLedgerStaleGenerationError)
      expect(await scope.storage.get("state")).toBeUndefined()
      expect(await userRows(databasePath)).toEqual(await userRows(sourcePath))
    } finally {
      await replay.host.close()
    }
  } finally {
    await rm(parent, { recursive: true, force: true })
  }
}, 30_000)

test("recovery refuses unpinned, conflicting and partial imports and releases failed owners", async () => {
  const parent = await privateDirectory()
  try {
    const { directory, databasePath } = await provisionedLedger(parent, "destination")
    const sourcePath = await fixtureIn(parent, "source", sourceRows)
    const fixture = { sourcePath, fixtureVersion: 1, expectedDigest: SOURCE_DIGEST } as const
    // @ts-expect-error Untyped callers cannot omit the pin.
    await expect(recoverStandaloneHostStorage(directory, { sourcePath, fixtureVersion: 1 })).rejects.toThrow(/pinned/)
    // @ts-expect-error Reject unsupported formats at runtime too.
    await expect(recoverStandaloneHostStorage(directory, { ...fixture, fixtureVersion: 2 })).rejects.toThrow(/unsupported/)
    await expect(recoverStandaloneHostStorage(directory, { ...fixture, sourcePath: "relative" })).rejects.toThrow(/absolute/)
    await expect(recoverStandaloneHostStorage(directory, { ...fixture, expectedDigest: DIGEST_B })).rejects.toThrow(/digest mismatch/)
    setStandaloneLedgerBarrierHooksForTests({ beforeCommit() { throw new Error("stop before import commit") } })
    await expect(recoverStandaloneHostStorage(directory, fixture)).rejects.toThrow("stop before import commit")
    setStandaloneLedgerBarrierHooksForTests(undefined)
    expect(await userRows(databasePath)).toEqual([])
    expect(metadataMap(await metadataRows(databasePath)).has(STANDALONE_LEDGER_IMPORT_KEY)).toBe(false)

    const { host } = await recoverStandaloneHostStorage(directory, fixture)
    await host.close()
    const other = await fixtureIn(parent, "other", [["state", "null"]])
    await expect(recoverStandaloneHostStorage(directory, {
      ...fixture, sourcePath: other, expectedDigest: legacyFixtureDigest([{ key: "state", value: "null" }]),
    })).rejects.toThrow(/different legacy import/)
    await rawExec(databasePath, "DELETE FROM kv WHERE key = ?", "wake")
    const partial = await userRows(databasePath)
    await expect(recoverStandaloneHostStorage(directory, fixture)).rejects.toThrow(/destination does not match/)
    expect(await userRows(databasePath)).toEqual(partial)
    const occupied = await seededLedger(parent, "occupied")
    await expect(recoverStandaloneHostStorage(occupied.directory, fixture)).rejects.toThrow(/empty destination/)
    const reopened = await openStandaloneHostStorage(directory)
    await reopened.close()
  } finally {
    await rm(parent, { recursive: true, force: true })
  }
}, 30_000)

async function openReorderedImport(parent: string, sourcePath: string) {
  const destination = await provisionedLedger(parent, "reordered-destination")
  const opened = await openStandaloneWorkspaceLedger(destination.directory)
  try {
    return await opened.importLegacyFixture({ sourcePath, fixtureVersion: 1 })
  } finally {
    await opened.close()
  }
}

test("fixture source is read from the validated descriptor across a path swap", async () => {
  const parent = await privateDirectory()
  try {
    const sourcePath = await fixtureIn(parent, "source", sourceRows)
    const replacement = await fixtureIn(parent, "replacement", [["state", '{"status":"swapped"}']])
    let swapped = false
    setLegacyFixtureOpenHookForTests(async path => {
      if (swapped) return
      swapped = true
      await rename(path, path + ".original")
      await rename(replacement, path)
    })
    const destination = await provisionedLedger(parent, "destination")
    const opened = await openStandaloneWorkspaceLedger(destination.directory)
    try {
      const result = await opened.importLegacyFixture({ sourcePath, fixtureVersion: 1 })
      expect(result).toMatchObject({ digest: SOURCE_DIGEST, rowCount: sourceRows.length, skipped: false })
      expect(await opened.transaction(tx => tx.get("state"))).toMatchObject({ status: "held" })
      expect(await opened.transaction(tx => tx.get("state"))).not.toEqual({ status: "swapped" })
      expect(await userRows(destination.databasePath)).toEqual(
        [...sourceRows].map(([key, value]) => ({ key, value })).sort((left, right) =>
          Buffer.compare(Buffer.from(left.key), Buffer.from(right.key))))
    } finally {
      await opened.close()
    }
  } finally {
    await rm(parent, { recursive: true, force: true })
  }
}, 30_000)

test("legacy fixture import is explicit, exact, versioned and idempotent", async () => {
  const parent = await privateDirectory()
  try {
    const sourcePath = await fixtureIn(parent, "source", sourceRows)
    const sourceBefore = await readFile(sourcePath)
    const expectedDigest = SOURCE_DIGEST
    expect(legacyFixtureDigest(sourceRows.map(([key, value]): LegacyFixtureRow => ({ key, value })))).toBe(SOURCE_DIGEST)
    const reordered = await fixtureIn(parent, "reordered", [...sourceRows].reverse())
    expect((await openReorderedImport(parent, reordered)).digest).toBe(SOURCE_DIGEST)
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
    const digestA = SOURCE_DIGEST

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

    const exposedParent = join(parent, "exposed-parent")
    await mkdir(exposedParent, { mode: 0o755 })
    await chmod(exposedParent, 0o755)
    const exposedParentSource = await writeFixture(join(exposedParent, "legacy.sqlite"), sourceRows)
    await expectImportRejected(join(parent, "exposed-parent-dest"), exposedParentSource, 1, /parent directory/)

    const parentLink = join(parent, "parent-link")
    await symlink(sourceDir, parentLink)
    await expectImportRejected(join(parent, "parent-link-dest"), join(parentLink, "legacy.sqlite"), 1, /parent directory/)

    const generated = await fixtureWithSchema(parent, "generated",
      "CREATE TABLE kv (key TEXT PRIMARY KEY NOT NULL, value TEXT NOT NULL, extra TEXT GENERATED ALWAYS AS (value) VIRTUAL)", sourceRows)
    await expectImportRejected(join(parent, "generated-dest"), generated, 1, /schema is unsupported/)
    const nocase = await fixtureWithSchema(parent, "fixture-nocase",
      "CREATE TABLE kv (key TEXT COLLATE NOCASE PRIMARY KEY NOT NULL, value TEXT NOT NULL)", sourceRows)
    await expectImportRejected(join(parent, "fixture-nocase-dest"), nocase, 1, /key collation is unsupported/)

    const extraTable = await fixtureIn(parent, "extra-table", sourceRows, "; CREATE TABLE extra(value TEXT)")
    await expectImportRejected(join(parent, "extra-table-dest"), extraTable, 1, /unexpected schema objects/)
    const malformedJSON = await fixtureIn(parent, "malformed-json", [["bad", "not-json"]])
    await expectImportRejected(join(parent, "malformed-json-dest"), malformedJSON, 1, /malformed JSON/)
    const reserved = await fixtureIn(parent, "reserved", [[OWNER_PREFIX + "owner", "1"]])
    await expectImportRejected(join(parent, "reserved-dest"), reserved, 1, /reserved keys/)
    const caseReserved = await fixtureIn(parent, "case-reserved", [[OWNER_PREFIX.toUpperCase() + "owner", "1"]])
    await expectImportRejected(join(parent, "case-reserved-dest"), caseReserved, 1, /reserved keys/)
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

    for (const suffix of ["-journal", "-wal", "-shm"]) {
      const sidecarDir = join(parent, "sidecar-dir" + suffix)
      await mkdir(sidecarDir, { mode: 0o700 })
      const sidecarSource = await writeFixture(join(sidecarDir, "legacy.sqlite"), sourceRows)
      const sidecar = sidecarSource + suffix
      await writeFile(sidecar, "preserve", { mode: 0o600 })
      await expectImportRejected(join(parent, "sidecar-dest" + suffix), sidecarSource, 1, /must not have SQLite sidecars/)
      expect(await readFile(sidecar, "utf8")).toBe("preserve")
    }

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

    const aliasDestination = await provisionedLedger(parent, "alias-destination")
    const aliasOpened = await openStandaloneWorkspaceLedger(aliasDestination.directory)
    const aliasPath = join(aliasDestination.directory, "alias.sqlite")
    try {
      await link(aliasDestination.databasePath, aliasPath)
      const aliasBefore = await readFile(aliasDestination.databasePath)
      await expect(aliasOpened.importLegacyFixture({ sourcePath: aliasPath, fixtureVersion: 1 }))
        .rejects.toThrow(/must not be the ledger database/)
      expect((await readFile(aliasDestination.databasePath)).equals(aliasBefore)).toBe(true)
    } finally {
      await rm(aliasPath, { force: true })
      await aliasOpened.close()
    }
  } finally {
    await rm(parent, { recursive: true, force: true })
  }
}, 60_000)

test("non-regular fixture sources such as FIFOs refuse promptly without writes", async () => {
  const parent = await privateDirectory()
  try {
    const fifoDir = join(parent, "fifo-dir")
    await mkdir(fifoDir, { mode: 0o700 })
    const fifoPath = join(fifoDir, "legacy.sqlite")
    const created = Bun.spawnSync(["mkfifo", fifoPath], { stdout: "ignore", stderr: "ignore" })
    if (!created.success) return
    await chmod(fifoPath, 0o600)
    const destination = await provisionedLedger(parent, "fifo-destination")
    const opened = await openStandaloneWorkspaceLedger(destination.directory)
    try {
      const before = await readFile(destination.databasePath)
      const outcome = await Promise.race([
        opened.importLegacyFixture({ sourcePath: fifoPath, fixtureVersion: 1 })
          .then(() => "resolved", (error: unknown) => error),
        new Promise<"timeout">(resolve => setTimeout(() => resolve("timeout"), 3000)),
      ])
      expect(outcome).not.toBe("timeout")
      expect(outcome).not.toBe("resolved")
      expect(outcome).toBeInstanceOf(Error)
      expect((outcome as Error).message).toMatch(/real regular file/)
      expect((await readFile(destination.databasePath)).equals(before)).toBe(true)
    } finally {
      await opened.close()
    }
  } finally {
    await rm(parent, { recursive: true, force: true })
  }
}, 30_000)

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
