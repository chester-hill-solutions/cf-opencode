import { Database } from "bun:sqlite"
import { afterEach, expect, test } from "bun:test"
import { chmodSync, existsSync, lstatSync, mkdirSync, renameSync, rmSync, symlinkSync, unlinkSync } from "node:fs"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { pathToFileURL } from "node:url"
import {
  openStandaloneWorkspaceLedger,
  provisionStandaloneWorkspaceLedger,
  setStandaloneLedgerBarrierHooksForTests,
  StandaloneLedgerCommitUncertainError,
} from "../scripts/standalone-workspace-ledger"

type OpenedLedger = Awaited<ReturnType<typeof openStandaloneWorkspaceLedger>>

async function privateDirectory(): Promise<string> {
  return mkdtemp(join(tmpdir(), "standalone-ledger-barrier-"))
}

async function provisionAndOpen(directory: string): Promise<OpenedLedger> {
  await provisionStandaloneWorkspaceLedger(directory)
  return openStandaloneWorkspaceLedger(directory)
}

async function expectUncertain(promise: Promise<unknown>): Promise<StandaloneLedgerCommitUncertainError> {
  try {
    await promise
  } catch (error) {
    expect(error).toBeInstanceOf(StandaloneLedgerCommitUncertainError)
    if (!(error instanceof StandaloneLedgerCommitUncertainError)) throw error
    return error
  }
  throw new Error("expected the operation to reject with a commit-uncertain error")
}

function messageOf(value: unknown): string {
  return value instanceof Error ? value.message : String(value)
}

function removeSymlinkIfPresent(path: string): void {
  try {
    if (lstatSync(path).isSymbolicLink()) unlinkSync(path)
  } catch {
    // The fixture may already be restored or removed.
  }
}

afterEach(() => {
  setStandaloneLedgerBarrierHooksForTests(undefined)
})

test("provisioning and every normal commit sync the verified directory after commit before acknowledging", async () => {
  const directory = await privateDirectory()
  try {
    const databasePath = join(directory, "workspace-tools.sqlite")
    const events: string[] = []
    setStandaloneLedgerBarrierHooksForTests({
      beforeDirectoryOpen(context) {
        events.push(context.phase + ":open")
        if (context.phase !== "transaction") return
        const probe = new Database(databasePath, { readonly: true })
        try {
          const row = probe.query("SELECT value FROM kv WHERE key = ?").get("order") as { value: string } | null
          events.push("tx-probe:" + (row ? String(JSON.parse(row.value)) : "missing"))
        } finally {
          probe.close()
        }
      },
      beforeDirectorySync(context) {
        events.push(context.phase + ":before-sync")
        if (context.phase !== "provision") return
        const probe = new Database(databasePath, { readonly: true })
        try {
          const table = probe.query("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'kv'").get() as { name: string } | null
          events.push("provision-schema:" + (table?.name ?? "missing"))
        } finally {
          probe.close()
        }
      },
      directorySync(context, sync) {
        events.push(context.phase + ":sync-start")
        sync()
        events.push(context.phase + ":sync-end")
      },
      directoryClose(context, close) {
        close()
        events.push(context.phase + ":closed")
      },
    })

    await provisionStandaloneWorkspaceLedger(directory)
    events.push("provision-ack")
    expect(events).toEqual([
      "provision:open", "provision:before-sync", "provision-schema:kv",
      "provision:sync-start", "provision:sync-end", "provision:closed", "provision-ack",
    ])

    events.length = 0
    const opened = await openStandaloneWorkspaceLedger(directory)
    try {
      const result = await opened.transaction(async transaction => {
        events.push("tx-callback-start")
        await transaction.put("order", "committed")
        events.push("tx-callback-end")
        return "result"
      })
      events.push("tx-ack")
      expect(result).toBe("result")
      expect(events).toEqual([
        "tx-callback-start", "tx-callback-end",
        "transaction:open", "tx-probe:committed", "transaction:before-sync",
        "transaction:sync-start", "transaction:sync-end", "transaction:closed", "tx-ack",
      ])

      events.length = 0
      const observed = await opened.ledger.transaction(async transaction => {
        events.push("ledger-read-callback")
        return transaction.get("order")
      })
      events.push("ledger-read-ack")
      expect(observed).toBe("committed")
      expect(events).toEqual([
        "ledger-read-callback", "transaction:open", "tx-probe:committed",
        "transaction:before-sync", "transaction:sync-start", "transaction:sync-end",
        "transaction:closed", "ledger-read-ack",
      ])
    } finally {
      await opened.close()
    }
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test("a callback failure before commit rolls back without calling the barrier or poisoning the handle", async () => {
  const directory = await privateDirectory()
  try {
    const opened = await provisionAndOpen(directory)
    try {
      let barriers = 0
      setStandaloneLedgerBarrierHooksForTests({ beforeDirectorySync() { barriers++ } })
      await expect(opened.transaction(async transaction => {
        await transaction.put("pre-commit", true)
        throw new Error("injected pre-commit failure")
      })).rejects.toThrow("injected pre-commit failure")
      expect(barriers).toBe(0)
      expect(await opened.transaction(transaction => transaction.get("pre-commit"))).toBeUndefined()
      expect(barriers).toBe(1)
      await opened.transaction(transaction => transaction.put("after-rollback", "committed"))
      expect(barriers).toBe(2)
      expect(await opened.transaction(transaction => transaction.get("after-rollback"))).toBe("committed")
    } finally {
      await opened.close()
    }
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test("a directory fsync failure after commit poisons the handle, refuses queued work, and preserves the committed row for reopen", async () => {
  const directory = await privateDirectory()
  try {
    const opened = await provisionAndOpen(directory)
    let signalEntered: (() => void) | undefined
    const entered = new Promise<void>(resolve => { signalEntered = resolve })
    let releaseGate: (() => void) | undefined
    const gate = new Promise<void>(resolve => { releaseGate = resolve })
    let barriers = 0
    let queuedCallbackRan = false
    let failOnce = true
    setStandaloneLedgerBarrierHooksForTests({
      directorySync(_context, sync) {
        barriers++
        if (failOnce) {
          failOnce = false
          throw new Error("injected directory fsync failure")
        }
        sync()
      },
    })
    try {
      const first = opened.transaction(async transaction => {
        await transaction.put("receipt", { status: "held" })
        signalEntered?.()
        await gate
        return "must-not-acknowledge"
      })
      await entered
      const queued = opened.transaction(async transaction => {
        queuedCallbackRan = true
        await transaction.put("queued", true)
        return "queued"
      })
      releaseGate?.()

      const error = await expectUncertain(first)
      expect(error.code).toBe("STANDALONE_LEDGER_COMMIT_UNCERTAIN")
      expect(error.message).toMatch(/commit uncertain/i)
      expect(error.message).toMatch(/reopen/i)
      expect(messageOf(error.cause)).toContain("injected directory fsync failure")
      const queuedError = await expectUncertain(queued)
      expect(queuedError.message).toMatch(/poisoned/i)
      expect(queuedCallbackRan).toBe(false)
      expect(barriers).toBe(1)

      await expect(opened.transaction(transaction => transaction.get("receipt"))).rejects.toBeInstanceOf(StandaloneLedgerCommitUncertainError)
      await expect(opened.ledger.transaction(transaction => transaction.put("later", true))).rejects.toThrow(/poisoned/i)
      await opened.close()
      setStandaloneLedgerBarrierHooksForTests(undefined)

      const reopened = await openStandaloneWorkspaceLedger(directory)
      try {
        const state = await reopened.ledger.transaction(async transaction => ({
          receipt: await transaction.get("receipt"),
          queued: await transaction.get("queued"),
          later: await transaction.get("later"),
        }))
        expect(state).toEqual({ receipt: { status: "held" }, queued: undefined, later: undefined })
        await reopened.ledger.transaction(transaction => transaction.put("after-reopen", "committed"))
        expect(await reopened.ledger.transaction(transaction => transaction.get("after-reopen"))).toBe("committed")
      } finally {
        await reopened.close()
      }
    } finally {
      releaseGate?.()
      await opened.close()
    }
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test("provisioning fails closed with a commit-uncertain error when its directory barrier fails", async () => {
  const directory = await privateDirectory()
  try {
    let barriers = 0
    setStandaloneLedgerBarrierHooksForTests({
      beforeDirectorySync(context) {
        if (context.phase === "provision") barriers++
      },
      directorySync(context, sync) {
        if (context.phase === "provision") throw new Error("injected provisioning directory fsync failure")
        sync()
      },
    })
    const error = await expectUncertain(provisionStandaloneWorkspaceLedger(directory))
    expect(error.message).toMatch(/commit uncertain/i)
    expect(error.message).toMatch(/provision/i)
    expect(messageOf(error.cause)).toContain("injected provisioning directory fsync failure")
    expect(barriers).toBe(1)
    expect(existsSync(join(directory, "workspace-tools.sqlite"))).toBe(true)
    expect(existsSync(join(directory, "workspace-tools.sqlite-journal"))).toBe(false)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test("a directory replacement after commit fails the barrier and preserves the committed row for reopen", async () => {
  const directory = await privateDirectory()
  const moved = directory + "-moved"
  try {
    const opened = await provisionAndOpen(directory)
    let swapped = false
    setStandaloneLedgerBarrierHooksForTests({
      beforeDirectoryOpen(context) {
        if (context.phase !== "transaction" || swapped) return
        swapped = true
        renameSync(directory, moved)
        mkdirSync(directory, { mode: 0o700 })
      },
    })
    try {
      const error = await expectUncertain(opened.transaction(async transaction => {
        await transaction.put("swapped", "replacement")
        return "ack"
      }))
      expect(error.message).toMatch(/commit uncertain/i)
      expect(messageOf(error.cause)).toContain("identity changed")
      await expect(opened.transaction(transaction => transaction.put("later", true))).rejects.toBeInstanceOf(StandaloneLedgerCommitUncertainError)
      await opened.close()
      setStandaloneLedgerBarrierHooksForTests(undefined)
      rmSync(directory, { recursive: true, force: true })
      renameSync(moved, directory)
      const reopened = await openStandaloneWorkspaceLedger(directory)
      try {
        expect(await reopened.transaction(transaction => transaction.get("swapped"))).toBe("replacement")
      } finally {
        await reopened.close()
      }
    } finally {
      setStandaloneLedgerBarrierHooksForTests(undefined)
      await opened.close()
      rmSync(moved, { recursive: true, force: true })
    }
  } finally {
    rmSync(moved, { recursive: true, force: true })
    await rm(directory, { recursive: true, force: true })
  }
})

test("a symlink swap after commit fails O_NOFOLLOW and preserves the committed row for reopen", async () => {
  const directory = await privateDirectory()
  const moved = directory + "-moved"
  try {
    const opened = await provisionAndOpen(directory)
    let swapped = false
    setStandaloneLedgerBarrierHooksForTests({
      beforeDirectoryOpen(context) {
        if (context.phase !== "transaction" || swapped) return
        swapped = true
        renameSync(directory, moved)
        symlinkSync(moved, directory)
      },
    })
    try {
      const error = await expectUncertain(opened.transaction(async transaction => {
        await transaction.put("swapped", "symlink")
        return "ack"
      }))
      expect(error.message).toMatch(/commit uncertain/i)
      const causeCode = (error.cause as NodeJS.ErrnoException | undefined)?.code
      expect(causeCode === "ELOOP" || causeCode === "ENOTDIR").toBe(true)
      await expect(opened.transaction(transaction => transaction.put("later", true))).rejects.toBeInstanceOf(StandaloneLedgerCommitUncertainError)
      await opened.close()
      setStandaloneLedgerBarrierHooksForTests(undefined)
      unlinkSync(directory)
      renameSync(moved, directory)
      const reopened = await openStandaloneWorkspaceLedger(directory)
      try {
        expect(await reopened.transaction(transaction => transaction.get("swapped"))).toBe("symlink")
      } finally {
        await reopened.close()
      }
    } finally {
      setStandaloneLedgerBarrierHooksForTests(undefined)
      await opened.close()
      removeSymlinkIfPresent(directory)
      rmSync(moved, { recursive: true, force: true })
    }
  } finally {
    rmSync(moved, { recursive: true, force: true })
    await rm(directory, { recursive: true, force: true })
  }
})

test("a directory permission widening after commit fails the barrier and preserves the committed row for reopen", async () => {
  const directory = await privateDirectory()
  try {
    const opened = await provisionAndOpen(directory)
    let widened = false
    setStandaloneLedgerBarrierHooksForTests({
      beforeDirectoryOpen(context) {
        if (context.phase !== "transaction" || widened) return
        widened = true
        chmodSync(directory, 0o755)
      },
    })
    try {
      const error = await expectUncertain(opened.transaction(async transaction => {
        await transaction.put("widened", true)
        return "ack"
      }))
      expect(error.message).toMatch(/commit uncertain/i)
      expect(messageOf(error.cause)).toContain("identity changed")
      await expect(opened.transaction(transaction => transaction.put("later", true))).rejects.toBeInstanceOf(StandaloneLedgerCommitUncertainError)
      await opened.close()
      setStandaloneLedgerBarrierHooksForTests(undefined)
      chmodSync(directory, 0o700)
      const reopened = await openStandaloneWorkspaceLedger(directory)
      try {
        expect(await reopened.transaction(transaction => transaction.get("widened"))).toBe(true)
      } finally {
        await reopened.close()
      }
    } finally {
      setStandaloneLedgerBarrierHooksForTests(undefined)
      await opened.close()
      chmodSync(directory, 0o700)
    }
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test("a directory close failure fails the barrier, closes the descriptor, and poisons the handle", async () => {
  const directory = await privateDirectory()
  try {
    const opened = await provisionAndOpen(directory)
    let syncs = 0
    let closes = 0
    setStandaloneLedgerBarrierHooksForTests({
      directorySync(_context, sync) {
        syncs++
        sync()
      },
      directoryClose(_context, close) {
        closes++
        close()
        throw new Error("injected directory close failure")
      },
    })
    try {
      const error = await expectUncertain(opened.transaction(async transaction => {
        await transaction.put("close-failure", "committed")
        return "ack"
      }))
      expect(error.message).toMatch(/commit uncertain/i)
      expect(messageOf(error.cause)).toContain("injected directory close failure")
      expect(syncs).toBe(1)
      expect(closes).toBe(1)
      await expect(opened.transaction(transaction => transaction.get("close-failure"))).rejects.toBeInstanceOf(StandaloneLedgerCommitUncertainError)
      await opened.close()
      setStandaloneLedgerBarrierHooksForTests(undefined)
      const reopened = await openStandaloneWorkspaceLedger(directory)
      try {
        expect(await reopened.transaction(transaction => transaction.get("close-failure"))).toBe("committed")
        await reopened.transaction(transaction => transaction.put("after-close-failure", "committed"))
        expect(await reopened.transaction(transaction => transaction.get("after-close-failure"))).toBe("committed")
      } finally {
        await reopened.close()
      }
    } finally {
      await opened.close()
    }
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

type BarrierFaultStage = "open" | "before-sync" | "sync" | "close"
type FaultCode = "ENOSPC" | "EIO"
type HeldEntry = { key: string; intent: string; receipt: string; wake: string; state: "held" }

const heldEntry: HeldEntry = { key: "op-1", intent: "reserve-1", receipt: "receipt-1", wake: "wake-1", state: "held" }
const faultStages: readonly BarrierFaultStage[] = ["open", "before-sync", "sync", "close"]
const faultCodes: readonly FaultCode[] = ["ENOSPC", "EIO"]

function codedFault(code: FaultCode, detail: string): Error {
  return Object.assign(new Error(detail), { code })
}

function hooksForBarrierStage(stage: BarrierFaultStage, phase: "provision" | "transaction", failure: Error) {
  return {
    beforeDirectoryOpen(context: { phase: string }) {
      if (context.phase === phase && stage === "open") throw failure
    },
    beforeDirectorySync(context: { phase: string }) {
      if (context.phase === phase && stage === "before-sync") throw failure
    },
    directorySync(context: { phase: string }, sync: () => void) {
      if (context.phase === phase && stage === "sync") throw failure
      sync()
    },
    directoryClose(context: { phase: string }, close: () => void) {
      close()
      if (context.phase === phase && stage === "close") throw failure
    },
  }
}

function expectHealthyDatabase(directory: string): void {
  const databasePath = join(directory, "workspace-tools.sqlite")
  const probe = new Database(databasePath, { readonly: true })
  try {
    const check = probe.query("PRAGMA quick_check").get() as { quick_check?: unknown } | null
    expect(check?.quick_check).toBe("ok")
  } finally {
    probe.close()
  }
  expect(lstatSync(databasePath).mode & 0o777).toBe(0o600)
  for (const suffix of ["-journal", "-wal", "-shm"]) expect(existsSync(databasePath + suffix)).toBe(false)
}

async function runPreCommitFault(code: FaultCode): Promise<void> {
  const directory = await privateDirectory()
  try {
    const opened = await provisionAndOpen(directory)
    await opened.transaction(transaction => transaction.put("baseline", { status: "held" }))
    const failure = codedFault(code, `injected ${code} pre-commit failure`)
    let failOnce = true
    let barriers = 0
    setStandaloneLedgerBarrierHooksForTests({
      beforeCommit() {
        if (!failOnce) return
        failOnce = false
        throw failure
      },
      beforeDirectorySync() { barriers++ },
    })
    try {
      await expect(opened.transaction(async transaction => {
        await transaction.put("faulted", "must-roll-back")
        await transaction.put("wake", "must-roll-back")
        return "must-not-acknowledge"
      })).rejects.toBe(failure)
      expect(barriers).toBe(0)
      expect(await opened.transaction(transaction => transaction.get("faulted"))).toBeUndefined()
      expect(await opened.transaction(transaction => transaction.get("baseline"))).toEqual({ status: "held" })
      await opened.transaction(transaction => transaction.put("after-fault", "committed"))
      expect(barriers).toBe(3)
      await opened.close()
      setStandaloneLedgerBarrierHooksForTests(undefined)

      const reopened = await openStandaloneWorkspaceLedger(directory)
      try {
        const state = await reopened.transaction(async transaction => ({
          baseline: await transaction.get("baseline"),
          faulted: await transaction.get("faulted"),
          wake: await transaction.get("wake"),
          afterFault: await transaction.get("after-fault"),
        }))
        expect(state).toEqual({
          baseline: { status: "held" }, faulted: undefined, wake: undefined, afterFault: "committed",
        })
      } finally {
        await reopened.close()
      }
      expectHealthyDatabase(directory)
    } finally {
      setStandaloneLedgerBarrierHooksForTests(undefined)
      await opened.close()
    }
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}

for (const code of faultCodes) {
  test(`${code} before commit rolls back without calling the barrier or poisoning the handle`, async () => {
    await runPreCommitFault(code)
  })
}

async function runPostCommitBarrierFault(stage: BarrierFaultStage, code: FaultCode): Promise<void> {
  const directory = await privateDirectory()
  try {
    const opened = await provisionAndOpen(directory)
    await opened.transaction(transaction => transaction.put("baseline", { status: "held" }))
    const failure = codedFault(code, `injected ${code} ${stage} failure`)
    setStandaloneLedgerBarrierHooksForTests(hooksForBarrierStage(stage, "transaction", failure))
    let firstCallbackRuns = 0
    let queuedCallbackRan = false
    try {
      const first = opened.transaction(async transaction => {
        firstCallbackRuns++
        await transaction.put("receipt", { status: "held" })
        await transaction.put("wake", "receipt")
        return "must-not-acknowledge"
      })
      const queued = opened.transaction(async transaction => {
        queuedCallbackRan = true
        await transaction.put("queued", true)
        return "queued"
      })
      const error = await expectUncertain(first)
      expect(error.code).toBe("STANDALONE_LEDGER_COMMIT_UNCERTAIN")
      expect((error.cause as NodeJS.ErrnoException | undefined)?.code).toBe(code)
      expect(messageOf(error.cause)).toBe(failure.message)
      const queuedError = await expectUncertain(queued)
      expect(queuedError.message).toMatch(/poisoned/i)
      expect(queuedCallbackRan).toBe(false)
      expect(firstCallbackRuns).toBe(1)
      await expect(opened.transaction(transaction => transaction.get("receipt"))).rejects.toBeInstanceOf(StandaloneLedgerCommitUncertainError)
      await expect(opened.ledger.transaction(transaction => transaction.put("later", true))).rejects.toThrow(/poisoned/i)
      await opened.close()
      setStandaloneLedgerBarrierHooksForTests(undefined)

      const reopened = await openStandaloneWorkspaceLedger(directory)
      try {
        const state = await reopened.transaction(async transaction => ({
          baseline: await transaction.get("baseline"),
          receipt: await transaction.get("receipt"),
          wake: await transaction.get("wake"),
          queued: await transaction.get("queued"),
          later: await transaction.get("later"),
        }))
        expect(state).toEqual({
          baseline: { status: "held" }, receipt: { status: "held" }, wake: "receipt",
          queued: undefined, later: undefined,
        })
      } finally {
        await reopened.close()
      }
      expectHealthyDatabase(directory)
    } finally {
      setStandaloneLedgerBarrierHooksForTests(undefined)
      await opened.close()
    }
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}

for (const code of faultCodes) {
  for (const stage of faultStages) {
    test(`a ${code} directory barrier failure at ${stage} after commit poisons the handle and preserves committed rows for reopen`, async () => {
      await runPostCommitBarrierFault(stage, code)
    })
  }
}

async function runProvisionBarrierFault(stage: BarrierFaultStage, code: FaultCode): Promise<void> {
  const directory = await privateDirectory()
  try {
    const failure = codedFault(code, `injected ${code} provision ${stage} failure`)
    setStandaloneLedgerBarrierHooksForTests(hooksForBarrierStage(stage, "provision", failure))
    const error = await expectUncertain(provisionStandaloneWorkspaceLedger(directory))
    expect(error.code).toBe("STANDALONE_LEDGER_COMMIT_UNCERTAIN")
    expect(error.message).toMatch(/provision/i)
    expect((error.cause as NodeJS.ErrnoException | undefined)?.code).toBe(code)
    expect(messageOf(error.cause)).toBe(failure.message)
    const databasePath = join(directory, "workspace-tools.sqlite")
    expect(existsSync(databasePath)).toBe(true)
    const before = await readFile(databasePath)
    await expect(provisionStandaloneWorkspaceLedger(directory)).rejects.toThrow()
    expect((await readFile(databasePath)).equals(before)).toBe(true)
    expectHealthyDatabase(directory)
  } finally {
    setStandaloneLedgerBarrierHooksForTests(undefined)
    await rm(directory, { recursive: true, force: true })
  }
}

for (const code of faultCodes) {
  for (const stage of faultStages) {
    test(`a ${code} provisioning barrier failure at ${stage} fails closed without overwriting the database`, async () => {
      await runProvisionBarrierFault(stage, code)
    })
  }
}

test("a reopened ledger accepts a fresh transaction after an uncertain EIO commit and preserves both outcomes", async () => {
  const directory = await privateDirectory()
  try {
    const opened = await provisionAndOpen(directory)
    const failure = codedFault("EIO", "injected post-commit directory EIO")
    setStandaloneLedgerBarrierHooksForTests({
      directorySync(context, sync) {
        if (context.phase === "transaction") throw failure
        sync()
      },
    })
    try {
      await expect(opened.transaction(async transaction => {
        await transaction.put("uncertain/receipt", { id: "original", state: "committed" })
        await transaction.put("uncertain/wake", { id: "original" })
      })).rejects.toMatchObject({ code: "STANDALONE_LEDGER_COMMIT_UNCERTAIN" })
    } finally {
      setStandaloneLedgerBarrierHooksForTests(undefined)
      await opened.close()
    }

    const recovered = await openStandaloneWorkspaceLedger(directory)
    try {
      await recovered.transaction(async transaction => {
        await transaction.put("after-reopen", { id: "fresh", state: "committed" })
      })
    } finally {
      await recovered.close()
    }

    const verified = await openStandaloneWorkspaceLedger(directory)
    try {
      expect(await verified.transaction(async transaction => ({
        receipt: await transaction.get("uncertain/receipt"),
        wake: await transaction.get("uncertain/wake"),
        fresh: await transaction.get("after-reopen"),
      }))).toEqual({
        receipt: { id: "original", state: "committed" },
        wake: { id: "original" },
        fresh: { id: "fresh", state: "committed" },
      })
    } finally {
      await verified.close()
    }
  } finally {
    setStandaloneLedgerBarrierHooksForTests(undefined)
    await rm(directory, { recursive: true, force: true })
  }
})

function interruptedCommitChildSource(directory: string, readyPath: string, ackPath: string): string {
  const moduleURL = pathToFileURL(join(import.meta.dir, "../scripts/standalone-workspace-ledger.ts")).href
  return `
    import { writeFileSync } from "node:fs"
    const ledger = await import(${JSON.stringify(moduleURL)})
    const directory = ${JSON.stringify(directory)}
    const readyPath = ${JSON.stringify(readyPath)}
    const ackPath = ${JSON.stringify(ackPath)}
    let firstBarrier = true
    ledger.setStandaloneLedgerBarrierHooksForTests({
      beforeDirectorySync(context) {
        if (!firstBarrier || context.phase !== "transaction") return
        firstBarrier = false
        writeFileSync(readyPath, "after-commit-before-directory-sync", { mode: 0o600 })
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0)
      },
    })
    const opened = await ledger.openStandaloneWorkspaceLedger(directory)
    const entry = await opened.transaction(async transaction => {
      const existing = await transaction.get("op/op-1")
      if (existing) return existing
      const value = ${JSON.stringify(heldEntry)}
      await transaction.put("op/op-1", value)
      await transaction.put("wake/wake-1", value.receipt)
      return value
    })
    await opened.close()
    writeFileSync(ackPath, JSON.stringify(entry), { mode: 0o600 })
    process.stdout.write("ACK " + JSON.stringify(entry) + "\\n")
  `
}

function spawnInterruptedCommit(readyPath: string, ackPath: string, directory: string) {
  return Bun.spawn([
    process.execPath, "--no-env-file", "--no-install", "--eval",
    interruptedCommitChildSource(directory, readyPath, ackPath),
  ], { stdout: "pipe", stderr: "pipe" })
}

test("SIGKILL between SQLite commit and the directory fsync emits no ACK and preserves committed rows for readback", async () => {
  const directory = await privateDirectory()
  const markerDirectory = await privateDirectory()
  const readyPath = join(markerDirectory, "after-commit-before-directory-sync")
  const ackPath = join(markerDirectory, "acknowledged")
  let child: ReturnType<typeof spawnInterruptedCommit> | undefined
  try {
    const opened = await provisionAndOpen(directory)
    await opened.transaction(transaction => transaction.put("baseline", { status: "held" }))
    await opened.close()

    child = spawnInterruptedCommit(readyPath, ackPath, directory)
    const deadline = Date.now() + 15_000
    while (!(await Bun.file(readyPath).exists())) {
      if (child.exitCode !== null) {
        throw new Error("transaction child exited before the post-commit barrier: " + await new Response(child.stderr).text())
      }
      if (Date.now() > deadline) throw new Error("transaction child did not reach the post-commit barrier")
      await Bun.sleep(10)
    }
    expect(existsSync(ackPath)).toBe(false)
    expect(child.exitCode).toBeNull()
    child.kill("SIGKILL")
    await child.exited
    expect(child.signalCode).toBe("SIGKILL")
    const stdout = await new Response(child.stdout).text()
    expect(stdout).not.toContain("ACK")
    expect(existsSync(ackPath)).toBe(false)
    child = undefined

    const reopened = await openStandaloneWorkspaceLedger(directory)
    try {
      const state = await reopened.transaction(async transaction => ({
        baseline: await transaction.get("baseline"),
        entry: await transaction.get("op/op-1"),
        wake: await transaction.get("wake/wake-1"),
        entries: (await transaction.list()).size,
      }))
      expect(state).toEqual({ baseline: { status: "held" }, entry: heldEntry, wake: "receipt-1", entries: 3 })
      const replayed = await reopened.transaction(async transaction => {
        await transaction.put("op/op-1", heldEntry)
        await transaction.put("wake/wake-1", heldEntry.receipt)
        return {
          entry: await transaction.get("op/op-1"),
          wake: await transaction.get("wake/wake-1"),
          entries: (await transaction.list()).size,
        }
      })
      expect(replayed).toEqual({ entry: heldEntry, wake: "receipt-1", entries: 3 })
    } finally {
      await reopened.close()
    }
    expectHealthyDatabase(directory)
  } finally {
    if (child && child.exitCode === null) {
      child.kill("SIGKILL")
      await child.exited
    }
    await rm(directory, { recursive: true, force: true })
    await rm(markerDirectory, { recursive: true, force: true })
  }
})
