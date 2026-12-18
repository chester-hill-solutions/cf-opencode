import { Database } from "bun:sqlite"
import { afterEach, beforeEach, expect, setSystemTime, test } from "bun:test"
import { copyFile, chmod, writeFile } from "node:fs/promises"
import { join } from "node:path"
import {
  setStandaloneLedgerBarrierHooksForTests, StandaloneLedgerCommitUncertainError,
} from "../../../scripts/standalone-workspace-ledger.ts"
import {
  EffectConflictError, FencingFloorError, StaleFenceError, beginOperation, openFencedAuthority,
  provisionFencedAuthority, reconcileOperation, startupSweep,
} from "./fencing-reference.mjs"
import {
  createFileWorkspaceApi, createPromptAdapter, createProviderAdapter, createStowAdapter, createUsageAdapter,
  runTurn,
} from "./fencing-reference-adapters.mjs"
import {
  cleanupRoots, clone, entries, fenceOf, hashLedger, newRoot, privateDir, requestJson, seedWorkspace,
} from "./fencing-reference-test-helpers.mjs"

afterEach(async () => {
  setStandaloneLedgerBarrierHooksForTests(undefined)
  setSystemTime()
  await cleanupRoots()
})

const TURN_DATE = "2026-12-17"
const TURN_NOW = Date.parse(TURN_DATE + "T12:00:00.000Z")

// Pin test-process time so Settings usage retention validation cannot depend on real Date.now.
beforeEach(() => setSystemTime(new Date(TURN_NOW)))

async function expectUncertain(promise) {
  try {
    await promise
  } catch (error) {
    expect(error).toBeInstanceOf(StandaloneLedgerCommitUncertainError)
    if (!(error instanceof StandaloneLedgerCommitUncertainError)) throw error
    return error
  }
  throw new Error("expected a commit-uncertain error")
}

function spyAdapter(kind, capabilities, observation) {
  const counters = { dispatches: 0, readbacks: 0 }
  return {
    kind, capabilities, counters: () => ({ ...counters }),
    async dispatch() {
      counters.dispatches++
      throw new Error("fixture sweep must not dispatch")
    },
    async readback() {
      counters.readbacks++
      return observation
    },
  }
}

test("T5 startup sweep performs zero traffic and writes, proves not-started only by contract, and reconciles once", async () => {
  const root = await newRoot("fencing-t5-")
  const stateDir = await privateDir(root, "state")
  const adapterRoot = await privateDir(root, "adapters")
  const workspaceRoot = await privateDir(root, "workspace")
  const scope = "synthetic-scope-t5"
  await provisionFencedAuthority(stateDir)
  await seedWorkspace(workspaceRoot)
  let authority = await openFencedAuthority(stateDir, { scope })
  const owner1 = await authority.claimOwner({ expectedGeneration: 0, ownerNonce: "seed-t5", now: TURN_NOW })
  const fence1 = fenceOf(owner1)
  const committedReceipt = await runTurn(authority, fence1, {
    prompt: createPromptAdapter(authority, { directory: adapterRoot }),
    usage: createUsageAdapter(authority),
  }, {
    conversationID: "conv-commit", reservationID: "op-committed", sessionID: "ses-commit",
    date: TURN_DATE, now: TURN_NOW, costUSD: 0.1, budgetUSD: 1,
    prompt: { text: "committed prompt" },
    usage: { sourceID: "evt-commit", costUSD: 0.01, input: 2, output: 1 },
  })
  await beginOperation(authority, fence1, {
    conversationID: "conv-proof", reservationID: "op-proof", costUSD: 0.1, budgetUSD: 1,
    effects: [{ kind: "provider-idempotent", operationID: "op-proof", request: { proof: true }, lookup: { proof: true } }],
    sessionID: "ses-proof", now: TURN_NOW,
  })
  for (const [name, kind] of [["unknown", "provider-opaque"], ["nofound", "provider-nofound"]]) {
    await beginOperation(authority, fence1, {
      conversationID: "conv-" + name, reservationID: "op-" + name, costUSD: 0.1, budgetUSD: 1,
      effects: [{ kind, operationID: "op-" + name, request: { name }, lookup: { name } }],
      sessionID: "ses-" + name, now: TURN_NOW,
    })
    await authority.markDispatched(fence1, { kind, operationID: "op-" + name }, { now: TURN_NOW })
  }
  await authority.close()

  authority = await openFencedAuthority(stateDir, { scope })
  const owner2 = await authority.claimOwner({ expectedGeneration: 1, ownerNonce: "sweeper-t5", now: TURN_NOW + 60000 })
  const fence2 = fenceOf(owner2)
  const promptAdapter = createPromptAdapter(authority, { directory: adapterRoot })
  const usageAdapter = createUsageAdapter(authority)
  const workspaceApi = createFileWorkspaceApi(workspaceRoot)
  const workspaceAdapter = createStowAdapter(authority, workspaceApi)
  const idempotentSpy = spyAdapter("provider-idempotent", { idempotentReadback: true, provesNotStarted: true }, { status: "not-found" })
  const opaqueSpy = spyAdapter("provider-opaque", { idempotentReadback: false, provesNotStarted: false }, { status: "unknown", reason: "no readback" })
  const nofoundSpy = spyAdapter("provider-nofound", { idempotentReadback: false, provesNotStarted: false }, { status: "not-found" })
  const adapters = {
    prompt: promptAdapter, usage: usageAdapter, "workspace-edit": workspaceAdapter,
    "provider-idempotent": idempotentSpy, "provider-opaque": opaqueSpy, "provider-nofound": nofoundSpy,
  }
  try {
    const before = {
      ledger: await hashLedger(stateDir),
      settings: entries(await authority.readSettingsRows()),
      prompts: clone(promptAdapter.state().prompts),
      workspaceWrites: workspaceApi.state().writes,
    }
    const sweep = await startupSweep(authority, fence2, adapters)
    expect(await hashLedger(stateDir)).toBe(before.ledger)
    expect(entries(await authority.readSettingsRows())).toEqual(before.settings)
    expect(promptAdapter.state().prompts).toEqual(before.prompts)
    expect(workspaceApi.state().writes).toBe(before.workspaceWrites)
    for (const adapter of Object.values(adapters)) expect(adapter.counters().dispatches).toBe(0)
    expect(promptAdapter.counters().readbacks).toBe(0)
    expect(usageAdapter.counters().readbacks).toBe(0)
    expect(workspaceAdapter.counters().readbacks).toBe(0)
    expect(idempotentSpy.counters().readbacks).toBe(0)
    expect(opaqueSpy.counters().readbacks).toBe(1)
    expect(nofoundSpy.counters().readbacks).toBe(1)
    expect(sweep.counts).toEqual({ total: 5, committed: 2, notStarted: 1, unknown: 2, failed: 0 })
    const classification = Object.fromEntries(sweep.entries.map(entry => [entry.operationID + ":" + entry.kind, entry.classification]))
    expect(classification).toEqual({
      "op-committed:prompt": "committed",
      "op-committed:usage": "committed",
      "op-proof:provider-idempotent": "not-started",
      "op-unknown:provider-opaque": "unknown",
      "op-nofound:provider-nofound": "unknown",
    })

    const beforeReconcileRows = entries(await authority.readSettingsRows())
    const rec = await reconcileOperation(authority, fence2, adapters, {
      operationID: "op-committed", conversationID: "conv-commit", now: TURN_NOW + 120000,
    })
    expect(rec.changes).toEqual([])
    expect(rec.receipt).toEqual(committedReceipt)
    expect(await authority.readOperationReceipt("op-committed", "conv-commit")).toEqual(committedReceipt)
    const recAgain = await reconcileOperation(authority, fence2, adapters, {
      operationID: "op-committed", conversationID: "conv-commit", now: TURN_NOW + 180000,
    })
    expect(recAgain).toEqual(rec)
    expect(entries(await authority.readSettingsRows())).toEqual(beforeReconcileRows)
    expect(beforeReconcileRows.filter(([key]) => key.startsWith("usage-source:"))).toHaveLength(1)
    expect(beforeReconcileRows.filter(([key]) => key.startsWith("usage:"))).toHaveLength(1)
    expect(beforeReconcileRows.filter(([key]) => key.startsWith("reservation-retired:"))).toHaveLength(1)
    expect(beforeReconcileRows.some(([key]) => key === "reservation:conv-commit")).toBe(false)
    expect(promptAdapter.state().prompts).toEqual(before.prompts)
    expect(workspaceApi.state().writes).toBe(before.workspaceWrites)

    const unknownRec = await reconcileOperation(authority, fence2, adapters, {
      operationID: "op-unknown", conversationID: "conv-unknown", now: TURN_NOW + 120000,
    })
    expect(unknownRec.changes).toHaveLength(1)
    expect(unknownRec.receipt).toBeNull()
    expect(unknownRec.effects.find(effect => effect.kind === "provider-opaque")?.state).toBe("unknown")
    const rowsAfterUnknown = entries(await authority.readSettingsRows())
    expect(rowsAfterUnknown).toEqual(beforeReconcileRows)
    expect(rowsAfterUnknown.some(([key]) => key === "reservation:conv-unknown")).toBe(true)
    const unknownAgain = await reconcileOperation(authority, fence2, adapters, {
      operationID: "op-unknown", conversationID: "conv-unknown", now: TURN_NOW + 180000,
    })
    expect(unknownAgain.changes).toEqual([])
    expect(entries(await authority.readSettingsRows())).toEqual(rowsAfterUnknown)
    expect(opaqueSpy.counters().dispatches).toBe(0)
    expect(opaqueSpy.counters().readbacks).toBe(3)

    const proofRec = await reconcileOperation(authority, fence2, adapters, {
      operationID: "op-proof", conversationID: "conv-proof", now: TURN_NOW + 120000,
    })
    expect(proofRec.changes).toEqual([])
    expect(proofRec.receipt).toBeNull()
    expect(entries(await authority.readSettingsRows()).some(([key]) => key === "reservation:conv-proof")).toBe(true)
    expect(idempotentSpy.counters().dispatches).toBe(0)
    expect(idempotentSpy.counters().readbacks).toBe(0)

    const nofoundRec = await reconcileOperation(authority, fence2, adapters, {
      operationID: "op-nofound", conversationID: "conv-nofound", now: TURN_NOW + 120000,
    })
    expect(nofoundRec.effects.find(effect => effect.kind === "provider-nofound")?.state).toBe("unknown")
    expect(nofoundRec.receipt).toBeNull()
    expect(entries(await authority.readSettingsRows()).some(([key]) => key === "reservation:conv-nofound")).toBe(true)
  } finally {
    await authority.close()
  }
})

test("T6 poisons on post-commit barrier faults, preserves committed state on reopen and rolls back pre-commit ENOSPC/EIO", async () => {
  const scope = "synthetic-scope-t6"
  {
    const root = await newRoot("fencing-t6-fence-")
    const directory = await privateDir(root, "state")
    await provisionFencedAuthority(directory)
    const authority = await openFencedAuthority(directory, { scope })
    let failOnce = true
    setStandaloneLedgerBarrierHooksForTests({
      directorySync(_context, sync) {
        if (failOnce) {
          failOnce = false
          throw new Error("injected fence allocation directory fsync failure")
        }
        sync()
      },
    })
    const error = await expectUncertain(authority.claimOwner({ expectedGeneration: 0, ownerNonce: "barrier-owner", now: 1000 }))
    expect(error.code).toBe("STANDALONE_LEDGER_COMMIT_UNCERTAIN")
    expect(error.message).toMatch(/reopen/i)
    const fence = { scope, generation: 1, ownerNonce: "barrier-owner" }
    let callbackRan = false
    await expectUncertain(authority.commit(fence, tx => {
      callbackRan = true
      return tx.put("fencing:v1:poison-probe", true)
    }))
    expect(callbackRan).toBe(false)
    await expectUncertain(authority.read(tx => tx.get("fencing:v1:poison-probe")))
    await expectUncertain(authority.settingsRequest(fence, requestJson("/usage/reserve", {
      conversationID: "conv-poison", reservationID: "res-poison", costUSD: 0.1,
    })))
    setStandaloneLedgerBarrierHooksForTests(undefined)
    await authority.close()
    const reopened = await openFencedAuthority(directory, { scope })
    try {
      expect(await reopened.readOwner()).toMatchObject({ generation: 1, ownerNonce: "barrier-owner", state: "active" })
      const next = await reopened.claimOwner({ expectedGeneration: 1, ownerNonce: "after-reopen", now: 2000 })
      expect(next.generation).toBe(2)
      expect(await reopened.read(tx => tx.get("fencing:v1:poison-probe"))).toBeUndefined()
    } finally {
      await reopened.close()
    }
  }

  {
    const root = await newRoot("fencing-t6-dispatch-")
    const directory = await privateDir(root, "state")
    const adapterRoot = await privateDir(root, "adapters")
    await provisionFencedAuthority(directory)
    let authority = await openFencedAuthority(directory, { scope })
    const owner = await authority.claimOwner({ expectedGeneration: 0, ownerNonce: "dispatch-owner", now: 1000 })
    const fence = fenceOf(owner)
    await authority.intentEffect(fence, {
      kind: "prompt", operationID: "op-dispatch", request: { text: "queued prompt" },
      lookup: { sessionID: "ses-dispatch", messageID: "msg_op-dispatch" },
    }, { now: 1000 })
    let failOnce = true
    setStandaloneLedgerBarrierHooksForTests({
      directorySync(_context, sync) {
        if (failOnce) {
          failOnce = false
          throw new Error("injected dispatch marker directory fsync failure")
        }
        sync()
      },
    })
    const error = await expectUncertain(authority.markDispatched(fence, { kind: "prompt", operationID: "op-dispatch" }, { now: 1000 }))
    expect(error.code).toBe("STANDALONE_LEDGER_COMMIT_UNCERTAIN")
    setStandaloneLedgerBarrierHooksForTests(undefined)
    await authority.close()
    authority = await openFencedAuthority(directory, { scope })
    try {
      expect((await authority.getEffect("prompt", "op-dispatch")).state).toBe("dispatched")
      const successor = await authority.claimOwner({ expectedGeneration: 1, ownerNonce: "dispatch-successor", now: 2000 })
      const promptAdapter = createPromptAdapter(authority, { directory: adapterRoot })
      const sweep = await startupSweep(authority, fenceOf(successor), { prompt: promptAdapter })
      expect(sweep.counts).toEqual({ total: 1, committed: 0, notStarted: 0, unknown: 1, failed: 0 })
      const rec = await reconcileOperation(authority, fenceOf(successor), { prompt: promptAdapter }, {
        operationID: "op-dispatch", now: 3000,
      })
      expect(rec.effects[0]?.state).toBe("unknown")
      expect(promptAdapter.counters().dispatches).toBe(0)
      expect(Object.keys(promptAdapter.state().prompts)).toEqual([])
    } finally {
      await authority.close()
    }
  }

  {
    const root = await newRoot("fencing-t6-completion-")
    const directory = await privateDir(root, "state")
    await provisionFencedAuthority(directory)
    let authority = await openFencedAuthority(directory, { scope })
    const owner = await authority.claimOwner({ expectedGeneration: 0, ownerNonce: "completion-owner", now: 1000 })
    const fence = fenceOf(owner)
    await authority.intentEffect(fence, { kind: "prompt", operationID: "op-complete", request: { text: "complete" } }, { now: 1000 })
    await authority.markDispatched(fence, { kind: "prompt", operationID: "op-complete" }, { now: 1000 })
    let entered = Promise.withResolvers()
    let release = Promise.withResolvers()
    let barriers = 0
    let failOnce = true
    setStandaloneLedgerBarrierHooksForTests({
      beforeDirectorySync() { barriers++ },
      directorySync(_context, sync) {
        if (failOnce) {
          failOnce = false
          throw new Error("injected completion directory fsync failure")
        }
        sync()
      },
    })
    const first = authority.completeEffect(fence, { kind: "prompt", operationID: "op-complete" }, { result: { ok: true } }, {
      now: 2000,
      finalize: async () => {
        entered.resolve()
        await release.promise
      },
    })
    await entered.promise
    let queuedRan = false
    const queued = authority.commit(fence, tx => {
      queuedRan = true
      return tx.put("fencing:v1:queued-probe", true)
    }, { now: 3000 })
    release.resolve()
    const error = await expectUncertain(first)
    expect(error.code).toBe("STANDALONE_LEDGER_COMMIT_UNCERTAIN")
    const queuedError = await expectUncertain(queued)
    expect(queuedError.message).toMatch(/poisoned/i)
    expect(queuedRan).toBe(false)
    expect(barriers).toBe(1)
    setStandaloneLedgerBarrierHooksForTests(undefined)
    await authority.close()
    authority = await openFencedAuthority(directory, { scope })
    try {
      const completed = await authority.getEffect("prompt", "op-complete")
      expect(completed).toMatchObject({ state: "committed", result: { ok: true } })
      expect(await authority.read(tx => tx.get("fencing:v1:queued-probe"))).toBeUndefined()
      const replay = await reconcileOperation(authority, fence, {}, { operationID: "op-complete", now: 4000 })
      expect(replay.changes).toEqual([])
      expect(replay.effects[0]?.state).toBe("committed")
      const same = await authority.completeEffect(fence, { kind: "prompt", operationID: "op-complete" }, { result: { ok: true } }, { now: 5000 })
      expect(same.changed).toBe(false)
      await expect(authority.completeEffect(fence, { kind: "prompt", operationID: "op-complete" }, {
        result: { different: true },
      }, { now: 5000 })).rejects.toBeInstanceOf(EffectConflictError)
    } finally {
      await authority.close()
    }
  }

  {
    const root = await newRoot("fencing-t6-precommit-")
    const directory = await privateDir(root, "state")
    await provisionFencedAuthority(directory)
    const authority = await openFencedAuthority(directory, { scope })
    try {
      const owner = await authority.claimOwner({ expectedGeneration: 0, ownerNonce: "precommit-owner", now: 1000 })
      const fence = fenceOf(owner)
      let barriers = 0
      setStandaloneLedgerBarrierHooksForTests({ beforeDirectorySync() { barriers++ } })
      for (const code of ["ENOSPC", "EIO"]) {
        const failure = Object.assign(new Error("injected pre-commit " + code), { code })
        const beforeCommit = barriers
        await expect(authority.commit(fence, async tx => {
          await tx.put("fencing:v1:rolled-back-" + code, true)
          throw failure
        })).rejects.toBe(failure)
        expect(barriers - beforeCommit).toBe(0)
        expect(await authority.read(tx => tx.get("fencing:v1:rolled-back-" + code))).toBeUndefined()
      }
      const beforeSuccessful = barriers
      await authority.commit(fence, tx => tx.put("fencing:v1:after-precommit", "committed"))
      expect(barriers - beforeSuccessful).toBe(1)
      expect(await authority.read(tx => tx.get("fencing:v1:after-precommit"))).toBe("committed")
      setStandaloneLedgerBarrierHooksForTests({
        beforeDirectorySync() { barriers++ },
        directorySync() {
          const failure = Object.assign(new Error("injected post-commit EIO"), { code: "EIO" })
          throw failure
        },
      })
      const beforeEio = barriers
      const error = await expectUncertain(authority.commit(fence, tx => tx.put("fencing:v1:eio-committed", true)))
      expect(error.cause?.code).toBe("EIO")
      expect(barriers - beforeEio).toBe(1)
    } finally {
      setStandaloneLedgerBarrierHooksForTests(undefined)
      await authority.close()
    }
  }
})

test("T7 clock jumps, expired leases, stale lock files and PID reuse never create a second owner or authorize stale effects", async () => {
  const root = await newRoot("fencing-t7-")
  const directory = await privateDir(root, "state")
  const adapterRoot = await privateDir(root, "adapters")
  const scope = "synthetic-scope-t7"
  await provisionFencedAuthority(directory)
  setSystemTime(new Date(TURN_NOW))
  const authority = await openFencedAuthority(directory, { scope })
  try {
    const owner1 = await authority.claimOwner({ expectedGeneration: 0, ownerNonce: "clock-old", now: TURN_NOW })
    const oldFence = fenceOf(owner1)
    await beginOperation(authority, oldFence, {
      conversationID: "conv-t7", reservationID: "res-t7", costUSD: 0.1, budgetUSD: 1,
      effects: [{ kind: "prompt", operationID: "res-t7", request: { text: "clock prompt" }, lookup: { sessionID: "ses-t7", messageID: "msg_res-t7" } }],
      sessionID: "ses-t7", now: TURN_NOW,
    })
    await authority.markDispatched(oldFence, { kind: "prompt", operationID: "res-t7" }, { now: TURN_NOW })
    const lease = { ownerGeneration: 1, ownerNonce: "clock-old", expiresAt: TURN_NOW + 1000 }
    await writeFile(join(directory, "liveness-leases.json"), JSON.stringify({ leases: [lease], pid: process.pid }) + "\n", { mode: 0o600 })

    setSystemTime(new Date(TURN_NOW + 30 * 86_400_000))
    expect(Date.now()).toBeGreaterThan(lease.expiresAt)
    const owner2 = await authority.claimOwner({
      expectedGeneration: 1, ownerNonce: "clock-new", now: TURN_NOW + 30 * 86_400_000,
    })
    const newFence = fenceOf(owner2)
    expect(owner2.generation).toBe(2)

    await expect(authority.commit(oldFence, tx => tx.put("fencing:v1:clock-probe", true)))
      .rejects.toBeInstanceOf(StaleFenceError)
    await expect(authority.markDispatched(oldFence, { kind: "prompt", operationID: "res-t7" }, { now: TURN_NOW + 30 * 86_400_000 }))
      .rejects.toBeInstanceOf(StaleFenceError)
    await expect(authority.completeEffect(oldFence, { kind: "prompt", operationID: "res-t7" }, { result: { stale: true } }))
      .rejects.toBeInstanceOf(StaleFenceError)
    await expect(authority.settingsRequest(oldFence, requestJson("/usage/release", {
      conversationID: "conv-t7", reservationID: "res-t7", date: TURN_DATE,
    }))).rejects.toBeInstanceOf(StaleFenceError)
    const promptAdapter = createPromptAdapter(authority, { directory: adapterRoot })
    const record = await authority.getEffect("prompt", "res-t7")
    await expect(promptAdapter.dispatch(oldFence, record, { sessionID: "ses-t7", text: "stale clock prompt" }))
      .rejects.toBeInstanceOf(StaleFenceError)
    expect(Object.keys(promptAdapter.state().prompts)).toEqual([])

    setSystemTime(new Date(TURN_NOW - 30 * 86_400_000))
    await expect(authority.commit(oldFence, tx => tx.put("fencing:v1:clock-probe", true)))
      .rejects.toBeInstanceOf(StaleFenceError)
    await expect(authority.claimOwner({ expectedGeneration: 0, ownerNonce: "expired-lease-claim", now: TURN_NOW }))
      .rejects.toBeInstanceOf(StaleFenceError)
    expect(await authority.readOwner()).toMatchObject({ generation: 2, ownerNonce: "clock-new", state: "active" })
    const owners = await authority.read(tx => tx.list({ prefix: "fencing:v1:owner:", limit: 10 }))
    expect(owners.size).toBe(1)
    expect(Object.keys(authority).filter(name => /lease/i.test(name))).toEqual([])
    expect(newFence.generation).toBe(2)
    const owner3 = await authority.claimOwner({
      expectedGeneration: 2, ownerNonce: "pid-reused", now: TURN_NOW - 30 * 86_400_000,
    })
    expect(owner3.generation).toBe(3)
    await expect(authority.claimOwner({ expectedGeneration: 1, ownerNonce: "same-pid", now: TURN_NOW }))
      .rejects.toBeInstanceOf(StaleFenceError)
    await expect(authority.commit(newFence, tx => tx.put("fencing:v1:clock-probe", true)))
      .rejects.toBeInstanceOf(StaleFenceError)
    expect((await authority.read(tx => tx.list({ prefix: "fencing:v1:owner:", limit: 10 }))).size).toBe(1)
  } finally {
    await authority.close()
  }
})

test("T8 restores an older valid snapshot locally and refuses only when a newer expected floor is supplied", async () => {
  const root = await newRoot("fencing-t8-")
  const original = await privateDir(root, "original")
  const backup = await privateDir(root, "backup")
  const restoreLocal = await privateDir(root, "restore-local")
  const restoreFloor = await privateDir(root, "restore-floor")
  const restoreClaim = await privateDir(root, "restore-claim")
  const scope = "synthetic-scope-t8"
  await provisionFencedAuthority(original)
  let authority = await openFencedAuthority(original, { scope })
  const owner1 = await authority.claimOwner({ expectedGeneration: 0, ownerNonce: "snap-owner", now: 1000 })
  const oldFence = fenceOf(owner1)
  await authority.intentEffect(oldFence, { kind: "prompt", operationID: "op-snap", request: { text: "snapshot" } }, { now: 1000 })
  await authority.close()

  await copyFile(join(original, "workspace-tools.sqlite"), join(backup, "workspace-tools.sqlite"))
  await chmod(join(backup, "workspace-tools.sqlite"), 0o600)
  authority = await openFencedAuthority(original, { scope })
  await authority.claimOwner({ expectedGeneration: 1, ownerNonce: "online-2", now: 2000 })
  await authority.claimOwner({ expectedGeneration: 2, ownerNonce: "online-3", now: 3000 })
  await authority.close()

  await copyFile(join(backup, "workspace-tools.sqlite"), join(restoreLocal, "workspace-tools.sqlite"))
  await chmod(join(restoreLocal, "workspace-tools.sqlite"), 0o600)
  const local = await openFencedAuthority(restoreLocal, { scope })
  try {
    expect(await local.readOwner()).toMatchObject({ generation: 1, ownerNonce: "snap-owner", state: "active" })
    await local.commit(oldFence, tx => tx.put("fencing:v1:local-snapshot-probe", "accepted-without-external-floor"))
    expect(await local.read(tx => tx.get("fencing:v1:local-snapshot-probe"))).toBe("accepted-without-external-floor")
  } finally {
    await local.close()
  }

  await copyFile(join(backup, "workspace-tools.sqlite"), join(restoreFloor, "workspace-tools.sqlite"))
  await chmod(join(restoreFloor, "workspace-tools.sqlite"), 0o600)
  const beforeFloor = await hashLedger(restoreFloor)
  const floorError = await openFencedAuthority(restoreFloor, { scope, expectedMinimumGeneration: 3 })
    .then(() => null, error => error)
  expect(floorError).toBeInstanceOf(FencingFloorError)
  expect(floorError?.code).toBe("FENCING_FLOOR")
  expect(await hashLedger(restoreFloor)).toBe(beforeFloor)
  const probeFloor = new Database(join(restoreFloor, "workspace-tools.sqlite"), { readonly: true })
  try {
    expect(probeFloor.query("SELECT key FROM kv WHERE key = 'fencing:v1:local-snapshot-probe'").get()).toBeNull()
    const ownerRow = probeFloor.query("SELECT value FROM kv WHERE key LIKE 'fencing:v1:owner:%'").get()
    expect(JSON.parse(String(ownerRow.value)).generation).toBe(1)
  } finally {
    probeFloor.close()
  }

  await copyFile(join(backup, "workspace-tools.sqlite"), join(restoreClaim, "workspace-tools.sqlite"))
  await chmod(join(restoreClaim, "workspace-tools.sqlite"), 0o600)
  const claimAuthority = await openFencedAuthority(restoreClaim, { scope })
  try {
    const beforeClaim = await hashLedger(restoreClaim)
    await expect(claimAuthority.claimOwner({
      expectedGeneration: 1, ownerNonce: "floor-refused", expectedMinimumGeneration: 3, now: 4000,
    })).rejects.toBeInstanceOf(FencingFloorError)
    expect(await hashLedger(restoreClaim)).toBe(beforeClaim)
    expect(await claimAuthority.readOwner()).toMatchObject({ generation: 1, ownerNonce: "snap-owner" })
    expect(await claimAuthority.read(tx => tx.get("fencing:v1:floor-effect-probe"))).toBeUndefined()
  } finally {
    await claimAuthority.close()
  }
})

test("T9 an adapter without idempotent readback stays unknown and held while idempotent readback resolves once", async () => {
  {
    const root = await newRoot("fencing-t9-unknown-")
    const stateDir = await privateDir(root, "state")
    const adapterRoot = await privateDir(root, "adapters")
    const scope = "synthetic-scope-t9-unknown"
    await provisionFencedAuthority(stateDir)
    let authority = await openFencedAuthority(stateDir, { scope })
    const owner1 = await authority.claimOwner({ expectedGeneration: 0, ownerNonce: "old-t9", now: TURN_NOW })
    const oldFence = fenceOf(owner1)
    await beginOperation(authority, oldFence, {
      conversationID: "conv-t9", reservationID: "res-t9", costUSD: 0.1, budgetUSD: 1,
      effects: [{ kind: "provider-charge", operationID: "res-t9", request: { amount: 5 }, lookup: { amount: 5 } }],
      sessionID: "ses-t9", now: TURN_NOW,
    })
    await authority.markDispatched(oldFence, { kind: "provider-charge", operationID: "res-t9" }, { now: TURN_NOW })
    const crashing = createProviderAdapter(authority, {
      directory: adapterRoot, idempotentReadback: false, failAfterAccept: true,
    })
    const record = await authority.getEffect("provider-charge", "res-t9")
    await expect(crashing.dispatch(oldFence, record, { amount: 5 })).rejects.toThrow(/connection lost after accept/)
    expect(crashing.state().accepts).toHaveLength(1)
    await authority.close()

    authority = await openFencedAuthority(stateDir, { scope })
    try {
      const owner2 = await authority.claimOwner({ expectedGeneration: 1, ownerNonce: "succ-t9", now: TURN_NOW + 60000 })
      const newFence = fenceOf(owner2)
      const provider = createProviderAdapter(authority, { directory: adapterRoot, idempotentReadback: false })
      const beforeRows = entries(await authority.readSettingsRows())
      const sweep = await startupSweep(authority, newFence, { "provider-charge": provider })
      expect(sweep.entries.find(entry => entry.operationID === "res-t9")?.classification).toBe("unknown")
      expect(entries(await authority.readSettingsRows())).toEqual(beforeRows)
      const reconciled = await reconcileOperation(authority, newFence, { "provider-charge": provider }, {
        operationID: "res-t9", conversationID: "conv-t9", now: TURN_NOW + 120000,
      })
      expect(reconciled.receipt).toBeNull()
      expect(reconciled.effects[0]).toMatchObject({
        kind: "provider-charge", operationID: "res-t9", state: "unknown",
      })
      expect(reconciled.effects[0]?.result).toBeUndefined()
      expect(provider.state().accepts).toHaveLength(1)
      expect(provider.counters().dispatches).toBe(0)
      expect(entries(await authority.readSettingsRows())).toEqual(beforeRows)
      expect(beforeRows.some(([key]) => key === "reservation:conv-t9")).toBe(true)
      expect(beforeRows.some(([key]) => key === "reservation-retired:" + JSON.stringify(["conv-t9", "res-t9"]))).toBe(false)
      expect(beforeRows.some(([key]) => key.startsWith("usage:"))).toBe(false)
      const again = await reconcileOperation(authority, newFence, { "provider-charge": provider }, {
        operationID: "res-t9", conversationID: "conv-t9", now: TURN_NOW + 180000,
      })
      expect(again.changes).toEqual([])
      expect(provider.state().accepts).toHaveLength(1)
      expect(provider.counters().dispatches).toBe(0)
    } finally {
      await authority.close()
    }
  }

  {
    const root = await newRoot("fencing-t9-idempotent-")
    const stateDir = await privateDir(root, "state")
    const adapterRoot = await privateDir(root, "adapters")
    const scope = "synthetic-scope-t9-idempotent"
    await provisionFencedAuthority(stateDir)
    let authority = await openFencedAuthority(stateDir, { scope })
    const owner1 = await authority.claimOwner({ expectedGeneration: 0, ownerNonce: "old-t9i", now: TURN_NOW })
    const oldFence = fenceOf(owner1)
    await beginOperation(authority, oldFence, {
      conversationID: "conv-t9i", reservationID: "res-t9i", costUSD: 0.1, budgetUSD: 1,
      effects: [{ kind: "provider-charge", operationID: "res-t9i", request: { amount: 7 }, lookup: { amount: 7 } }],
      sessionID: "ses-t9i", now: TURN_NOW,
    })
    await authority.markDispatched(oldFence, { kind: "provider-charge", operationID: "res-t9i" }, { now: TURN_NOW })
    const crashing = createProviderAdapter(authority, {
      directory: adapterRoot, idempotentReadback: true, failAfterAccept: true,
    })
    const record = await authority.getEffect("provider-charge", "res-t9i")
    await expect(crashing.dispatch(oldFence, record, { amount: 7 })).rejects.toThrow(/connection lost after accept/)
    expect(crashing.state().accepts).toHaveLength(1)
    await authority.close()

    authority = await openFencedAuthority(stateDir, { scope })
    try {
      const owner2 = await authority.claimOwner({ expectedGeneration: 1, ownerNonce: "succ-t9i", now: TURN_NOW + 60000 })
      const newFence = fenceOf(owner2)
      const provider = createProviderAdapter(authority, { directory: adapterRoot, idempotentReadback: true })
      const sweep = await startupSweep(authority, newFence, { "provider-charge": provider })
      expect(sweep.entries.find(entry => entry.operationID === "res-t9i")?.classification).toBe("committed-remote")
      expect(provider.counters().dispatches).toBe(0)
      const reconciled = await reconcileOperation(authority, newFence, { "provider-charge": provider }, {
        operationID: "res-t9i", conversationID: "conv-t9i", now: TURN_NOW + 120000,
      })
      expect(reconciled.receipt).not.toBeNull()
      expect(reconciled.receipt?.settled).toBe(true)
      expect(reconciled.effects[0]?.state).toBe("committed")
      const committed = await authority.getEffect("provider-charge", "res-t9i")
      const storedReceipt = crashing.state().byKey[committed.idempotencyKey]?.receipt
      expect(committed.result).toEqual(storedReceipt)
      expect(provider.state().accepts).toHaveLength(1)
      expect(provider.counters().dispatches).toBe(0)
      const again = await reconcileOperation(authority, newFence, { "provider-charge": provider }, {
        operationID: "res-t9i", conversationID: "conv-t9i", now: TURN_NOW + 180000,
      })
      expect(again.changes).toEqual([])
      expect(again.receipt).toEqual(reconciled.receipt)
      expect(provider.state().accepts).toHaveLength(1)
      expect(provider.counters().dispatches).toBe(0)
      const rows = await authority.readSettingsRows()
      expect(rows.has("reservation:conv-t9i")).toBe(true)
      expect(rows.has("reservation-retired:" + JSON.stringify(["conv-t9i", "res-t9i"]))).toBe(false)
    } finally {
      await authority.close()
    }
  }
})
