import { Database } from "bun:sqlite"
import { afterEach, expect, test } from "bun:test"
import { lstat, readFile, rm } from "node:fs/promises"
import { join } from "node:path"
import { OWNER_PREFIX } from "../scripts/standalone-ledger-owner"
import {
  STANDALONE_LEDGER_IMPORT_KEY,
  STANDALONE_LEDGER_SCHEMA_KEY,
  STANDALONE_LEDGER_MIGRATION_PREFIX,
} from "../scripts/standalone-ledger-schema"
import {
  openStandaloneWorkspaceLedger,
  setStandaloneLedgerBarrierHooksForTests,
  setStandaloneLedgerMigrationStepsForTests,
  STANDALONE_LEDGER_MIGRATIONS,
  StandaloneLedgerCommitUncertainError,
  StandaloneLedgerStaleGenerationError,
  type StandaloneLedgerMigration,
} from "../scripts/standalone-workspace-ledger"
import {
  DIGEST_A,
  DIGEST_B,
  MIGRATION_KEY,
  childMigrationSource,
  expectOpenRejectsUnchanged,
  failingStep,
  fixtureIn,
  legacyLedger,
  legacyLedgerSchema,
  metadataMap,
  metadataRows,
  privateDirectory,
  provisionedLedger,
  rawExec,
  seededLedger,
  sourceRows,
  testSteps,
  userRows,
  waitForFile,
} from "./standalone-ledger-migration-fixture"

afterEach(() => {
  setStandaloneLedgerBarrierHooksForTests(undefined)
  setStandaloneLedgerMigrationStepsForTests(undefined)
})

test("schema metadata opens legacy databases read-only-unchanged and migrates once", async () => {
  const parent = await privateDirectory()
  try {
    const legacy = await legacyLedger(parent, "legacy", [
      ["receipt", '{"status":"held","attempt":1}'],
      ["unicode/☃", '{"null":null,"bytes":"AAEC/w=="}'],
    ])
    const before = await readFile(legacy.databasePath)
    const modeBefore = (await lstat(legacy.databasePath)).mode
    const readOnly = await openStandaloneWorkspaceLedger(legacy.directory)
    try {
      expect(await readOnly.transaction(tx => tx.get("receipt"))).toEqual({ status: "held", attempt: 1 })
      expect([...(await readOnly.transaction(tx => tx.list())).keys()]).toEqual(["receipt", "unicode/☃"])
    } finally {
      await readOnly.close()
    }
    expect((await readFile(legacy.databasePath)).equals(before)).toBe(true)
    expect((await lstat(legacy.databasePath)).mode).toBe(modeBefore)

    const opened = await openStandaloneWorkspaceLedger(legacy.directory)
    try {
      const builtIn = STANDALONE_LEDGER_MIGRATIONS[0]
      expect(builtIn?.id).toBe("0001-schema-metadata")
      expect(builtIn?.digest).toMatch(/^[0-9a-f]{64}$/)
      const result = await opened.migrate()
      expect(result.applied).toEqual(["0001-schema-metadata"])
      expect(result.schemaVersion).toBe(1)
      expect(result.fence).toEqual(opened.fence)
      const metadata = metadataMap(await metadataRows(legacy.databasePath))
      expect(metadata.get(STANDALONE_LEDGER_SCHEMA_KEY)).toBe('{"schemaVersion":1}')
      expect(JSON.parse(metadata.get(MIGRATION_KEY) ?? "null")).toMatchObject({
        migrationID: "0001-schema-metadata",
        digest: builtIn?.digest,
      })
      expect(await userRows(legacy.databasePath)).toEqual([
        { key: "receipt", value: '{"status":"held","attempt":1}' },
        { key: "unicode/☃", value: '{"null":null,"bytes":"AAEC/w=="}' },
      ])
      expect((await opened.migrate()).applied).toEqual([])
    } finally {
      await opened.close()
    }
    const reopened = await openStandaloneWorkspaceLedger(legacy.directory)
    try {
      expect((await reopened.migrate()).applied).toEqual([])
      expect(await reopened.transaction(tx => tx.get("receipt"))).toEqual({ status: "held", attempt: 1 })
    } finally {
      await reopened.close()
    }

    const fresh = await provisionedLedger(parent, "fresh")
    const freshOpened = await openStandaloneWorkspaceLedger(fresh.directory)
    try {
      expect(metadataMap(await metadataRows(fresh.databasePath)).get(STANDALONE_LEDGER_SCHEMA_KEY)).toBe('{"schemaVersion":1}')
      expect((await freshOpened.migrate()).applied).toEqual(["0001-schema-metadata"])
      expect((await freshOpened.migrate()).applied).toEqual([])
    } finally {
      await freshOpened.close()
    }
  } finally {
    await rm(parent, { recursive: true, force: true })
  }
}, 30_000)

test("a normal mutation on a legacy ledger persists schema metadata alongside owner metadata", async () => {
  const parent = await privateDirectory()
  try {
    const legacy = await legacyLedger(parent, "legacy-write", [["receipt", '{"status":"held"}']])
    const opened = await openStandaloneWorkspaceLedger(legacy.directory)
    try {
      await opened.transaction(tx => tx.put("wake", { token: "token-1" }))
    } finally {
      await opened.close()
    }
    const metadata = metadataMap(await metadataRows(legacy.databasePath))
    expect(metadata.get(STANDALONE_LEDGER_SCHEMA_KEY)).toBe('{"schemaVersion":1}')
    expect(metadata.has(OWNER_PREFIX + "owner")).toBe(true)
    expect(metadata.has(STANDALONE_LEDGER_IMPORT_KEY)).toBe(false)
    expect(await userRows(legacy.databasePath)).toEqual([
      { key: "receipt", value: '{"status":"held"}' },
      { key: "wake", value: '{"token":"token-1"}' },
    ])
    const reopened = await openStandaloneWorkspaceLedger(legacy.directory)
    try {
      expect(await reopened.transaction(tx => tx.get("wake"))).toEqual({ token: "token-1" })
    } finally {
      await reopened.close()
    }
  } finally {
    await rm(parent, { recursive: true, force: true })
  }
}, 30_000)

test("non-BINARY key collation refuses and reserved prefixes are rejected case-insensitively", async () => {
  const parent = await privateDirectory()
  try {
    const nocase = await legacyLedgerSchema(parent, "nocase",
      "CREATE TABLE kv (key TEXT COLLATE NOCASE PRIMARY KEY NOT NULL, value TEXT NOT NULL)",
      [["state", '{"status":"held"}']])
    await expectOpenRejectsUnchanged(nocase.directory, nocase.databasePath, /key collation is unsupported/)

    const destination = await provisionedLedger(parent, "reserved")
    const opened = await openStandaloneWorkspaceLedger(destination.directory)
    try {
      await opened.transaction(async tx => {
        await tx.put("state", "visible")
        await expect(tx.put("\u0001STANDALONE-LEDGER:SCHEMA", "{}")).rejects.toThrow("key is invalid")
        await expect(tx.get("\u0001STANDALONE-LEDGER:SCHEMA")).rejects.toThrow("key is invalid")
      })
      expect([...(await opened.transaction(tx => tx.list())).keys()]).toEqual(["state"])
      expect(metadataMap(await metadataRows(destination.databasePath)).has("\u0001STANDALONE-LEDGER:SCHEMA")).toBe(false)
    } finally {
      await opened.close()
    }
  } finally {
    await rm(parent, { recursive: true, force: true })
  }
}, 30_000)

test("future, malformed and inconsistent schema metadata refuse before writes", async () => {
  const parent = await privateDirectory()
  try {
    const future = await seededLedger(parent, "future")
    await rawExec(future.databasePath, "UPDATE kv SET value = ? WHERE key = ?",
      JSON.stringify({ schemaVersion: 2 }), STANDALONE_LEDGER_SCHEMA_KEY)
    await expectOpenRejectsUnchanged(future.directory, future.databasePath, /schema version is unsupported/)

    const malformed = await seededLedger(parent, "malformed")
    await rawExec(malformed.databasePath, "UPDATE kv SET value = ? WHERE key = ?",
      JSON.stringify({ schemaVersion: 1, extra: true }), STANDALONE_LEDGER_SCHEMA_KEY)
    await expectOpenRejectsUnchanged(malformed.directory, malformed.databasePath, /schema record is malformed/)

    const receipt = await seededLedger(parent, "receipt")
    await rawExec(receipt.databasePath, "INSERT INTO kv(key,value) VALUES(?,?)",
      MIGRATION_KEY, JSON.stringify({ migrationID: "0001-schema-metadata" }))
    await expectOpenRejectsUnchanged(receipt.directory, receipt.databasePath, /migration receipt is malformed/)

    const missing = await seededLedger(parent, "missing-schema")
    await rawExec(missing.databasePath, "DELETE FROM kv WHERE key = ?", STANDALONE_LEDGER_SCHEMA_KEY)
    await rawExec(missing.databasePath, "INSERT INTO kv(key,value) VALUES(?,?)", MIGRATION_KEY,
      JSON.stringify({ migrationID: "0001-schema-metadata", digest: DIGEST_A, appliedAt: 1 }))
    await expectOpenRejectsUnchanged(missing.directory, missing.databasePath, /schema metadata is missing/)

    const unknown = await seededLedger(parent, "unknown-metadata")
    await rawExec(unknown.databasePath, "INSERT INTO kv(key,value) VALUES(?,?)", OWNER_PREFIX + "unknown", "1")
    await expectOpenRejectsUnchanged(unknown.directory, unknown.databasePath, /reserved metadata keys/)

    const unknownReceipt = await seededLedger(parent, "unknown-receipt")
    await rawExec(unknownReceipt.databasePath, "INSERT INTO kv(key,value) VALUES(?,?)",
      STANDALONE_LEDGER_MIGRATION_PREFIX + "0002-future",
      JSON.stringify({ migrationID: "0002-future", digest: DIGEST_A, appliedAt: 1 }))
    await expectOpenRejectsUnchanged(unknownReceipt.directory, unknownReceipt.databasePath, /unknown migration receipt/)

    const futureImport = await seededLedger(parent, "future-import")
    await rawExec(futureImport.databasePath, "INSERT INTO kv(key,value) VALUES(?,?)", STANDALONE_LEDGER_IMPORT_KEY,
      JSON.stringify({ fixtureVersion: 2, digest: DIGEST_A, rowCount: 1, importedAt: 1 }))
    await expectOpenRejectsUnchanged(futureImport.directory, futureImport.databasePath,
      /legacy import fixture version is unsupported/)
  } finally {
    await rm(parent, { recursive: true, force: true })
  }
}, 30_000)

test("migration step failure rolls back its rows and replay resumes without duplicates", async () => {
  const parent = await privateDirectory()
  try {
    const legacy = await legacyLedger(parent, "legacy", [["legacy", '{"status":"keep"}']])
    const opened = await openStandaloneWorkspaceLedger(legacy.directory)
    try {
      setStandaloneLedgerMigrationStepsForTests(failingStep(testSteps()))
      await expect(opened.migrate()).rejects.toThrow("injected migration step failure")
      expect([...(await opened.transaction(tx => tx.list())).keys()]).toEqual(["legacy", "migrated/a", "wake/a"])
      const metadata = metadataMap(await metadataRows(legacy.databasePath))
      expect(metadata.has(STANDALONE_LEDGER_MIGRATION_PREFIX + "0001-test-a")).toBe(true)
      expect(metadata.has(STANDALONE_LEDGER_MIGRATION_PREFIX + "0002-test-b")).toBe(false)

      setStandaloneLedgerMigrationStepsForTests(testSteps())
      const resumed = await opened.migrate()
      expect(resumed.applied).toEqual(["0002-test-b"])
      expect((await opened.migrate()).applied).toEqual([])
      expect([...(await opened.transaction(tx => tx.list())).keys()])
        .toEqual(["legacy", "migrated/a", "migrated/b", "wake/a"])
      expect(await opened.transaction(tx => tx.get("migrated/b"))).toEqual({ step: 2 })
      expect(await opened.transaction(tx => tx.get("migrated/b-partial"))).toBeUndefined()
    } finally {
      await opened.close()
    }
  } finally {
    await rm(parent, { recursive: true, force: true })
  }
}, 30_000)

test("SIGKILL during migration apply rolls back and replay applies exactly once", async () => {
  const parent = await privateDirectory()
  const marker = await privateDirectory()
  const readyPath = join(marker, "ready")
  let child: ReturnType<typeof Bun.spawn> | undefined
  try {
    const legacy = await legacyLedger(parent, "legacy", [["legacy", '{"status":"keep"}']])
    child = Bun.spawn([process.execPath, "--no-env-file", "--no-install", "--eval", childMigrationSource(legacy.directory, readyPath)],
      { stdout: "ignore", stderr: "pipe" })
    await waitForFile(readyPath)
    child.kill("SIGKILL")
    await child.exited
    expect(child.signalCode).toBe("SIGKILL")
    child = undefined

    const steps: StandaloneLedgerMigration[] = [{
      id: "0001-child-migration",
      digest: DIGEST_A,
      async apply(tx) {
        await tx.put("child/state", { status: "staged" })
        await tx.put("child/wake", "staged")
      },
    }]
    const reopened = await openStandaloneWorkspaceLedger(legacy.directory)
    try {
      expect([...(await reopened.transaction(tx => tx.list())).keys()]).toEqual(["legacy"])
      expect(metadataMap(await metadataRows(legacy.databasePath)).size).toBe(0)
      setStandaloneLedgerMigrationStepsForTests(steps)
      const result = await reopened.migrate()
      expect(result.applied).toEqual(["0001-child-migration"])
      expect([...(await reopened.transaction(tx => tx.list())).keys()])
        .toEqual(["child/state", "child/wake", "legacy"])
      expect((await reopened.migrate()).applied).toEqual([])
    } finally {
      await reopened.close()
    }
    const verified = await openStandaloneWorkspaceLedger(legacy.directory)
    try {
      expect(await verified.transaction(tx => tx.get("child/state"))).toEqual({ status: "staged" })
      const receipts = await metadataRows(legacy.databasePath)
      expect(receipts.filter(row => row.key === STANDALONE_LEDGER_MIGRATION_PREFIX + "0001-child-migration").length).toBe(1)
    } finally {
      await verified.close()
    }
  } finally {
    if (child && child.exitCode === null) {
      child.kill("SIGKILL")
      await child.exited
    }
    await rm(parent, { recursive: true, force: true })
    await rm(marker, { recursive: true, force: true })
  }
}, 30_000)

test("post-commit barrier failure during migration poisons the handle without partial rows", async () => {
  const parent = await privateDirectory()
  try {
    const legacy = await legacyLedger(parent, "legacy", [["legacy", '{"status":"keep"}']])
    const opened = await openStandaloneWorkspaceLedger(legacy.directory)
    const steps: StandaloneLedgerMigration[] = [{
      id: "0001-barrier",
      digest: DIGEST_A,
      async apply(tx) {
        await tx.put("barrier/one", 1)
        await tx.put("barrier/two", 2)
      },
    }]
    setStandaloneLedgerMigrationStepsForTests(steps)
    setStandaloneLedgerBarrierHooksForTests({
      directorySync(context, sync) {
        if (context.phase === "transaction") {
          const probe = new Database(legacy.databasePath, { readonly: true })
          try {
            const staged = probe.query("SELECT 1 FROM kv WHERE key = 'barrier/one'").get()
            if (staged) throw new Error("injected post-commit directory failure")
          } finally {
            probe.close()
          }
        }
        sync()
      },
    })
    try {
      const error = await opened.migrate().then(() => undefined, (failure: unknown) => failure)
      expect(error).toBeInstanceOf(StandaloneLedgerCommitUncertainError)
      expect((error as StandaloneLedgerCommitUncertainError).code).toBe("STANDALONE_LEDGER_COMMIT_UNCERTAIN")
      await expect(opened.migrate()).rejects.toBeInstanceOf(StandaloneLedgerCommitUncertainError)
    } finally {
      await opened.close()
    }
    setStandaloneLedgerBarrierHooksForTests(undefined)
    const reopened = await openStandaloneWorkspaceLedger(legacy.directory)
    try {
      expect([...(await reopened.transaction(tx => tx.list())).keys()])
        .toEqual(["barrier/one", "barrier/two", "legacy"])
      expect((await reopened.migrate()).applied).toEqual([])
    } finally {
      await reopened.close()
    }
  } finally {
    await rm(parent, { recursive: true, force: true })
  }
}, 30_000)

test("stale owner fence refuses migration and import without changing destination bytes", async () => {
  const parent = await privateDirectory()
  try {
    const sourcePath = await fixtureIn(parent, "source", sourceRows)
    const destination = await provisionedLedger(parent, "destination")
    const first = await openStandaloneWorkspaceLedger(destination.directory)
    const staleFence = first.fence
    await first.transaction(tx => tx.put("state", "original"))
    await first.close()

    const reopened = await openStandaloneWorkspaceLedger(destination.directory)
    try {
      const before = await readFile(destination.databasePath)
      await expect(reopened.migrate({ expectedFence: staleFence }))
        .rejects.toBeInstanceOf(StandaloneLedgerStaleGenerationError)
      await expect(reopened.importLegacyFixture({ sourcePath, fixtureVersion: 1, expectedFence: staleFence }))
        .rejects.toBeInstanceOf(StandaloneLedgerStaleGenerationError)
      await expect(reopened.migrate({
        expectedFence: { generation: reopened.fence.generation, ownerNonce: "different-owner" },
      })).rejects.toBeInstanceOf(StandaloneLedgerStaleGenerationError)
      expect((await readFile(destination.databasePath)).equals(before)).toBe(true)
      expect(await reopened.transaction(tx => tx.get("state"))).toBe("original")
      const migrated = await reopened.migrate({ expectedFence: reopened.fence })
      expect(migrated.applied).toEqual(["0001-schema-metadata"])
    } finally {
      await reopened.close()
    }
  } finally {
    await rm(parent, { recursive: true, force: true })
  }
}, 30_000)


test("migration digest conflicts refuse before applying or duplicating rows", async () => {
  const parent = await privateDirectory()
  try {
    const destination = await provisionedLedger(parent, "destination")
    const opened = await openStandaloneWorkspaceLedger(destination.directory)
    try {
      expect((await opened.migrate()).applied).toEqual(["0001-schema-metadata"])
    } finally {
      await opened.close()
    }
    await rawExec(destination.databasePath, "UPDATE kv SET value = ? WHERE key = ?",
      JSON.stringify({ migrationID: "0001-schema-metadata", digest: DIGEST_B, appliedAt: 1 }), MIGRATION_KEY)
    const bytesBefore = await readFile(destination.databasePath)
    const reopened = await openStandaloneWorkspaceLedger(destination.directory)
    try {
      await expect(reopened.migrate()).rejects.toThrow(/migration digest conflict for 0001-schema-metadata/)
      expect((await readFile(destination.databasePath)).equals(bytesBefore)).toBe(true)
    } finally {
      await reopened.close()
    }
  } finally {
    await rm(parent, { recursive: true, force: true })
  }
}, 30_000)
