import { Database } from "bun:sqlite"
import { expect, test } from "bun:test"
import { existsSync, readFileSync, writeFileSync } from "node:fs"
import { chmod, link, lstat, mkdir, mkdtemp, readFile, rm, symlink } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { pathToFileURL } from "node:url"
import {
  openStandaloneWorkspaceLedger,
  provisionStandaloneWorkspaceLedger,
  STANDALONE_LEDGER_MAX_PENDING_TRANSACTIONS,
  StandaloneLedgerNestedTransactionError,
  StandaloneLedgerOverloadError,
  StandaloneLedgerOwnedError,
  StandaloneLedgerStaleGenerationError,
} from "../scripts/standalone-workspace-ledger"
import { OWNER_KEY } from "../scripts/standalone-ledger-owner"
import { acquireStateLock } from "../scripts/standalone-state-lock"

const moduleURL = pathToFileURL(join(import.meta.dir, "../scripts/standalone-workspace-ledger.ts")).href
type Opened = Awaited<ReturnType<typeof openStandaloneWorkspaceLedger>>
type Fence = Opened["fence"]

async function privateDirectory(): Promise<string> {
  return mkdtemp(join(tmpdir(), "standalone-ledger-owner-"))
}

async function provisionAndOpen(): Promise<{ directory: string; opened: Opened }> {
  const directory = await privateDirectory()
  await provisionStandaloneWorkspaceLedger(directory)
  const opened = await openStandaloneWorkspaceLedger(directory)
  return { directory, opened }
}

function childSource(directory: string, readyPath: string): string {
  return `
    import { writeFileSync } from "node:fs"
    const ledger = await import(${JSON.stringify(moduleURL)})
    const opened = await ledger.openStandaloneWorkspaceLedger(${JSON.stringify(directory)})
    await opened.transaction(async transaction => {
      await transaction.put("receipt/op-1", { status: "held", intent: "reserve-1" })
      await transaction.put("wake/op-1", "held")
    })
    writeFileSync(${JSON.stringify(readyPath)}, JSON.stringify(opened.fence), { mode: 0o600 })
    await new Promise(() => { setInterval(() => {}, 60_000) })
  `
}

async function waitForFile(path: string, timeoutMs = 15_000): Promise<string> {
  const deadline = performance.now() + timeoutMs
  while (performance.now() < deadline) {
    if (existsSync(path)) return readFileSync(path, "utf8")
    await Bun.sleep(20)
  }
  throw new Error("owner child did not publish its fence")
}

async function withTimeout<T>(promise: Promise<T>, milliseconds: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("nested transaction stalled past the bound")), milliseconds)
  })
  try { return await Promise.race([promise, timeout]) }
  finally { clearTimeout(timer) }
}

test("a second process is refused before opening, and SIGKILL takeover advances the generation", async () => {
  const directory = await privateDirectory()
  const marker = await privateDirectory()
  const readyPath = join(marker, "owner-ready.json")
  let child: ReturnType<typeof Bun.spawn> | undefined
  try {
    await provisionStandaloneWorkspaceLedger(directory)
    child = Bun.spawn([
      process.execPath, "--no-env-file", "--no-install", "--eval", childSource(directory, readyPath),
    ], { stdout: "ignore", stderr: "pipe" })
    const first = JSON.parse(await waitForFile(readyPath)) as Fence
    expect(first.generation).toBe(1)

    const refused = await openStandaloneWorkspaceLedger(directory).then(() => undefined, (error: unknown) => error)
    expect(refused).toBeInstanceOf(StandaloneLedgerOwnedError)
    expect((refused as StandaloneLedgerOwnedError).code).toBe("STANDALONE_LEDGER_OWNED")

    child.kill("SIGKILL")
    await child.exited
    expect(child.signalCode).toBe("SIGKILL")
    child = undefined

    const reopened = await openStandaloneWorkspaceLedger(directory)
    try {
      expect(reopened.fence.generation).toBe(first.generation + 1)
      expect(reopened.fence.ownerNonce).not.toBe(first.ownerNonce)
      expect(await reopened.transaction(async transaction => ({
        receipt: await transaction.get("receipt/op-1"),
        wake: await transaction.get("wake/op-1"),
      }))).toEqual({ receipt: { status: "held", intent: "reserve-1" }, wake: "held" })
      const before = await reopened.transaction(transaction => transaction.list())
      const stale = await reopened.transaction(async transaction => {
        await transaction.put("receipt/op-2", { status: "must-not-commit" })
        await transaction.put("wake/op-2", "must-not-commit")
        return "stale"
      }, undefined, first).then(() => undefined, (error: unknown) => error)
      expect(stale).toBeInstanceOf(StandaloneLedgerStaleGenerationError)
      expect((stale as StandaloneLedgerStaleGenerationError).code).toBe("STANDALONE_LEDGER_STALE_GENERATION")
      expect(await reopened.transaction(transaction => transaction.list())).toEqual(before)
    } finally {
      await reopened.close()
    }
  } finally {
    if (child && child.exitCode === null) {
      child.kill("SIGKILL")
      await child.exited
    }
    await rm(directory, { recursive: true, force: true })
    await rm(marker, { recursive: true, force: true })
  }
}, 30_000)

test("handles in one process share a fence and release ownership only after the last close", async () => {
  const { directory, opened } = await provisionAndOpen()
  try {
    await opened.transaction(async transaction => {
      await transaction.put("state", { phase: "admitting" })
      await transaction.put("wake", "token-1")
    })
    const second = await openStandaloneWorkspaceLedger(directory)
    expect(second.fence).toEqual(opened.fence)
    await opened.close()
    await expect(OpenLedgerProbe(second)).resolves.toBe("token-1")
    await second.close()
    const reopened = await openStandaloneWorkspaceLedger(directory)
    try {
      expect(reopened.fence.generation).toBe(opened.fence.generation + 1)
      const wrongNonce = await reopened.transaction(async transaction => {
        await transaction.put("state", { phase: "changed" })
        return "wrong-nonce"
      }, undefined, { generation: reopened.fence.generation, ownerNonce: "different-owner" })
        .then(() => undefined, (error: unknown) => error)
      expect(wrongNonce).toBeInstanceOf(StandaloneLedgerStaleGenerationError)
      expect(await reopened.transaction(transaction => transaction.get("state"))).toEqual({ phase: "admitting" })
    } finally {
      await reopened.close()
    }
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

function OpenLedgerProbe(opened: Opened): Promise<unknown> {
  return opened.transaction(transaction => transaction.get("wake"))
}

test("unknown owner schema, path aliases and symlinks refuse before mutating bytes", async () => {
  const parent = await privateDirectory()
  try {
    const future = join(parent, "future")
    await mkdir(future, { mode: 0o700 })
    await provisionStandaloneWorkspaceLedger(future)
    const seed = await openStandaloneWorkspaceLedger(future)
    await seed.transaction(async transaction => {
      await transaction.put("receipt", "held")
      await transaction.put("wake", "held")
    })
    await seed.close()
    const databasePath = join(future, "workspace-tools.sqlite")
    const raw = new Database(databasePath)
    const ownerRow = raw.query("SELECT key, value FROM kv WHERE key = ?").get(OWNER_KEY) as { key: string; value: string }
    expect(JSON.parse(ownerRow.value)).toMatchObject({ schemaVersion: 1, generation: 1 })
    raw.query("UPDATE kv SET value = ? WHERE key = ?").run(JSON.stringify({ ...JSON.parse(ownerRow.value), schemaVersion: 2 }), ownerRow.key)
    raw.close()
    const futureBefore = await readFile(databasePath)
    const futureMode = (await lstat(databasePath)).mode
    await expect(openStandaloneWorkspaceLedger(future)).rejects.toThrow("schema version is unsupported")
    expect((await readFile(databasePath)).equals(futureBefore)).toBe(true)
    expect((await lstat(databasePath)).mode).toBe(futureMode)

    const foreign = join(parent, "foreign-schema")
    await mkdir(foreign, { mode: 0o700 })
    const foreignPath = join(foreign, "workspace-tools.sqlite")
    const foreignDb = new Database(foreignPath)
    foreignDb.exec("CREATE TABLE kv (key TEXT PRIMARY KEY NOT NULL, value TEXT NOT NULL); CREATE TABLE ledger_migrations (version INTEGER PRIMARY KEY)")
    foreignDb.close()
    await chmod(foreignPath, 0o600)
    const foreignBefore = await readFile(foreignPath)
    await expect(openStandaloneWorkspaceLedger(foreign)).rejects.toThrow("unexpected schema objects")
    expect((await readFile(foreignPath)).equals(foreignBefore)).toBe(true)

    const aliased = join(parent, "aliased")
    await mkdir(aliased, { mode: 0o700 })
    await provisionStandaloneWorkspaceLedger(aliased)
    await link(join(aliased, "workspace-tools.sqlite"), join(aliased, "alias.sqlite"))
    const aliasBefore = await readFile(join(aliased, "workspace-tools.sqlite"))
    await expect(openStandaloneWorkspaceLedger(aliased)).rejects.toThrow("without aliases")
    expect((await readFile(join(aliased, "workspace-tools.sqlite"))).equals(aliasBefore)).toBe(true)

    const linked = join(parent, "linked-db")
    await mkdir(linked, { mode: 0o700 })
    const outside = join(parent, "outside.sqlite")
    writeFileSync(outside, "not a database", { mode: 0o600 })
    await symlink(outside, join(linked, "workspace-tools.sqlite"))
    await expect(openStandaloneWorkspaceLedger(linked)).rejects.toThrow("private, owned, regular file")
    await expect(openStandaloneWorkspaceLedger(resolve(parent))).rejects.toThrow()
    await expect(openStandaloneWorkspaceLedger("relative-state")).rejects.toThrow("must be absolute")
  } finally {
    await rm(parent, { recursive: true, force: true })
  }
})

test("nested awaited transactions refuse without stalling and roll back the outer write", async () => {
  const { directory, opened } = await provisionAndOpen()
  try {
    const nested = opened.transaction(async transaction => {
      await transaction.put("outer", "must-roll-back")
      await opened.ledger.transaction(async inner => {
        await inner.put("inner", "must-not-write")
      })
      return "unreachable"
    })
    const outcome = await withTimeout(nested.then(() => undefined, (error: unknown) => error), 1000)
    expect(outcome).toBeInstanceOf(StandaloneLedgerNestedTransactionError)
    expect((outcome as StandaloneLedgerNestedTransactionError).code).toBe("STANDALONE_LEDGER_NESTED_TRANSACTION")
    expect(await opened.transaction(transaction => transaction.list())).toEqual(new Map())
    await opened.transaction(transaction => transaction.put("after-nested", "committed"))
    expect(await opened.transaction(transaction => transaction.get("after-nested"))).toBe("committed")

    const direct = await withTimeout(opened.transaction(async () => {
      await opened.transaction(async () => "never")
      return "unreachable"
    }).then(() => undefined, (error: unknown) => error), 1000)
    expect(direct).toBeInstanceOf(StandaloneLedgerNestedTransactionError)
  } finally {
    await opened.close()
    await rm(directory, { recursive: true, force: true })
  }
})

test("the transaction queue refuses bounded overload without poisoning the handle", async () => {
  const { directory, opened } = await provisionAndOpen()
  try {
    const entered = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const held = opened.transaction(async transaction => {
      await transaction.put("held", true)
      entered.resolve()
      await release.promise
      return "held"
    })
    await entered.promise
    const first = opened.queueWait()
    let callbacks = 0
    const attempts = Array.from({ length: STANDALONE_LEDGER_MAX_PENDING_TRANSACTIONS + 20 }, (_, index) =>
      opened.transaction(async transaction => {
        callbacks++
        await transaction.put("queued/" + index, index)
        return index
      }))
    const whileHeld = opened.queueWait()
    const queuedSince = performance.now()
    const outcomesPromise = Promise.allSettled([held, ...attempts])
    const minimumWait = performance.now() - queuedSince
    release.resolve()
    const outcomes = await outcomesPromise
    expect(first.started).toBe(1)
    expect(whileHeld).toEqual(first)
    const drained = opened.queueWait()
    expect(drained.started).toBe(STANDALONE_LEDGER_MAX_PENDING_TRANSACTIONS)
    expect(drained.lastMs).toBeGreaterThanOrEqual(minimumWait)
    expect(drained.lastMs).toBeGreaterThan(0)
    expect(drained.maxMs).toBeGreaterThanOrEqual(drained.lastMs)
    expect(outcomes[0]).toEqual({ status: "fulfilled", value: "held" })
    const rejected = outcomes.slice(1).filter(result => result.status === "rejected")
    const fulfilled = outcomes.slice(1).filter(result => result.status === "fulfilled")
    expect(rejected.length).toBeGreaterThanOrEqual(20)
    expect(fulfilled.length).toBe(STANDALONE_LEDGER_MAX_PENDING_TRANSACTIONS - 1)
    for (const result of rejected) {
      if (result.status !== "rejected") throw new Error("expected overload rejection")
      expect(result.reason).toBeInstanceOf(StandaloneLedgerOverloadError)
      expect((result.reason as StandaloneLedgerOverloadError).code).toBe("STANDALONE_LEDGER_OVERLOAD")
    }
    expect(callbacks).toBe(STANDALONE_LEDGER_MAX_PENDING_TRANSACTIONS - 1)
    await opened.transaction(transaction => transaction.put("after-overload", "committed"))
    expect(await opened.transaction(transaction => transaction.get("after-overload"))).toBe("committed")
  } finally {
    await opened.close()
    await rm(directory, { recursive: true, force: true })
  }
})

test("production JSON text preserves order, null, Unicode and byte strings without exposing owner metadata", async () => {
  const { directory, opened } = await provisionAndOpen()
  try {
    const value = {
      z: null,
      a: "line\u0000é/\u2603",
      bytes: Buffer.from([0, 1, 254, 255]).toString("base64"),
      number: 1.25,
      nested: { second: true, first: [1, "2"] },
    }
    await opened.transaction(async transaction => {
      await transaction.put("json", value)
      await expect(transaction.put("bad", () => undefined)).rejects.toThrow()
      await expect(transaction.get("\u0001standalone-ledger:owner")).rejects.toThrow("key is invalid")
    })
    expect(await opened.transaction(transaction => transaction.get("json"))).toEqual(value)
    expect([...(await opened.transaction(transaction => transaction.list({ prefix: "" }))).keys()]).toEqual(["json"])
    const raw = new Database(join(directory, "workspace-tools.sqlite"), { readonly: true })
    try {
      const stored = raw.query("SELECT value FROM kv WHERE key = 'json'").get() as { value: string }
      expect(stored.value).toBe(JSON.stringify(value))
      const metadata = raw.query("SELECT value FROM kv WHERE key = ?").get("\u0001standalone-ledger:owner") as { value: string }
      expect(JSON.parse(metadata.value)).toMatchObject({ schemaVersion: 1, generation: opened.fence.generation })
    } finally {
      raw.close()
    }
  } finally {
    await opened.close()
    await rm(directory, { recursive: true, force: true })
  }
})

test("live PID-token lock refuses a same-process second acquisition without stealing it", async () => {
  const directory = await privateDirectory()
  const lock = await acquireStateLock(directory, "owner.lock", { label: "Test lock" })
  try {
    await expect(acquireStateLock(directory, "owner.lock", { label: "Test lock" }))
      .rejects.toThrow("Another instance owns this state directory")
  } finally {
    await lock.release()
    await rm(directory, { recursive: true, force: true })
  }
})
