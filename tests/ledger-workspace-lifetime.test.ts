import { expect, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  acquireLedgerWorkspace, bindLedgerWorkspace,
} from "../bench/hybrid/storage/ledger-workspace-lifetime"
import {
  openStandaloneWorkspaceLedger, provisionStandaloneWorkspaceLedger, StandaloneLedgerStaleGenerationError,
  type StandaloneLedgerFence, type StandaloneLedgerTransaction,
} from "../scripts/standalone-workspace-ledger"

test("production ledger fence rejects stale workspace handles and drains disposal once", async () => {
  const directory = await mkdtemp(join(tmpdir(), "ledger-workspace-lifetime-"))
  let ledger: Awaited<ReturnType<typeof openStandaloneWorkspaceLedger>> | undefined
  try {
    await provisionStandaloneWorkspaceLedger(directory)
    ledger = await openStandaloneWorkspaceLedger(directory)
    const store = {
      get fence(): StandaloneLedgerFence {
        if (!ledger) throw new Error("Standalone ledger is closed")
        return ledger.fence
      },
      transaction: <T>(
        run: (tx: StandaloneLedgerTransaction) => Promise<T>,
        current?: () => boolean,
        expectedFence?: StandaloneLedgerFence,
      ) => {
        if (!ledger) throw new Error("Standalone ledger is closed")
        return ledger.transaction(run, current, expectedFence)
      },
    }
    const acquired = await acquireLedgerWorkspace(store)
    expect(acquired.generation).toBe(ledger.fence.generation)
    let disconnects = 0
    const stale = bindLedgerWorkspace(store, acquired, () => { disconnects++ })
    const pendingKey = "workspace-tool:v1:pending"
    await stale.ledger.transaction(tx => tx.put(pendingKey, { result: { status: "unknown" } }))
    expect(await stale.status()).toBe("active")

    // A reopened production ledger allocates the next generation; the old
    // handle fails its expectedFence check before any callback or write.
    await ledger.close()
    ledger = await openStandaloneWorkspaceLedger(directory)
    const takeover = await acquireLedgerWorkspace(store)
    expect(takeover.generation).toBe(acquired.generation + 1)
    expect(takeover.ownerNonce).not.toBe(acquired.ownerNonce)
    await expect(stale.effect(async () => { throw new Error("stale effect ran") }))
      .rejects.toBeInstanceOf(StandaloneLedgerStaleGenerationError)
    await expect(stale.dispose()).rejects.toBeInstanceOf(StandaloneLedgerStaleGenerationError)
    expect(disconnects).toBe(0)

    const handle = bindLedgerWorkspace(store, takeover, () => { disconnects++ })
    expect(await handle.status()).toBe("active")
    expect(await handle.dispose()).toBe("draining")
    expect(disconnects).toBe(0)
    await expect(handle.ledger.transaction(tx => tx.put("workspace-tool:v1:new", { result: { status: "unknown" } })))
      .rejects.toThrow("workspace closing")
    await expect(handle.effect(async () => "late")).rejects.toThrow("workspace closing")
    expect(await handle.ledger.transaction(tx => tx.get(pendingKey)))
      .toEqual({ result: { status: "unknown" } })

    await handle.ledger.transaction(tx => tx.put(pendingKey, { result: { status: "committed" } }))
    expect(await handle.status()).toBe("released")
    expect(disconnects).toBe(1)
    expect(await handle.dispose()).toBe("released")
    expect(disconnects).toBe(1)
    await expect(handle.effect(async () => "released")).rejects.toThrow("workspace closing")
  } finally {
    await ledger?.close().catch(() => undefined)
    await rm(directory, { recursive: true, force: true })
  }
}, 30_000)
