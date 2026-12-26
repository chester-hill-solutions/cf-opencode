import { Database } from "bun:sqlite"
import { afterEach, beforeEach, expect, setSystemTime, test } from "bun:test"
import { existsSync } from "node:fs"
import { writeFile } from "node:fs/promises"
import { join } from "node:path"
import { setStandaloneLedgerBarrierHooksForTests } from "../../../scripts/standalone-workspace-ledger.ts"
import { handleSettingsAccountingRequest, validUsageDate } from "../../../src/settings-usage-ledger.ts"
import { readWorkspaceFile, readWorkspaceHead } from "../../../runtime/stow/workspace.mjs"
import {
  FencingPreconditionError, StaleFenceError, beginOperation, digestValue, openFencedAuthority,
  provisionFencedAuthority, reconcileOperation, resolveNotDispatchedOperation, startupSweep,
} from "./fencing-reference.mjs"
import {
  createFileWorkspaceApi, createPromptAdapter, createProviderAdapter, createStowAdapter, createUsageAdapter,
} from "./fencing-reference-adapters.mjs"
import {
  childStderr, cleanupRoots, clone, entries, fenceOf, hashLedger, newRoot, privateDir, readJson, requestJson,
  runContendingClaim, seedWorkspace, spawnFixtureChild, waitForJson, writeJson,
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

test("fixture clock is pinned for Settings retention validation", () => {
  expect(Date.now()).toBe(TURN_NOW)
  expect(validUsageDate(TURN_DATE, Date.now())).toBe(true)
  expect(validUsageDate(TURN_DATE, TURN_NOW + 365 * 86_400_000)).toBe(false)
})

function turnUuid(index) {
  return "00000000-0000-4000-8000-" + String(index).padStart(12, "0")
}

function baseTurn(baseRevision, index) {
  return {
    conversationID: "conv-t2", reservationID: "res-t2", sessionID: "ses-t2",
    date: TURN_DATE, now: TURN_NOW, costUSD: 0.1, budgetUSD: 1,
    prompt: { text: "hello world" },
    workspaceEdit: {
      expectedRevision: baseRevision, revisionID: turnUuid(index),
      edits: [{ path: "README.md", data: "edited\n" }],
    },
    usage: { sourceID: "evt-t2", costUSD: 0.01, input: 2, output: 1, assistantMessageID: "msg_assistant" },
    provider: { amount: 5 },
  }
}

test("T1 allocates monotonic generations across processes, reopen and contested step with barrier ordering", async () => {
  const root = await newRoot("fencing-t1-")
  const directory = await privateDir(root, "state")
  const scope = "synthetic-scope-t1"
  await provisionFencedAuthority(directory)

  const first = await runContendingClaim(root, directory, scope, 0, ["proc-a", "proc-b"], 1000)
  const firstWinners = first.filter(result => result.ok)
  const firstLosers = first.filter(result => !result.ok)
  expect(firstWinners).toHaveLength(1)
  expect(firstLosers).toHaveLength(1)
  expect(firstWinners[0].owner).toMatchObject({ schemaVersion: 1, scope, generation: 1, state: "active" })
  expect(firstLosers[0]).toMatchObject({ code: "FENCING_STALE_FENCE" })
  const owner1 = firstWinners[0].owner

  const second = await runContendingClaim(root, directory, scope, 1, ["proc-c", "proc-d"], 2000)
  const secondWinners = second.filter(result => result.ok)
  const secondLosers = second.filter(result => !result.ok)
  expect(secondWinners).toHaveLength(1)
  expect(secondLosers).toHaveLength(1)
  expect(secondWinners[0].owner.generation).toBe(2)
  expect(secondLosers[0]).toMatchObject({ code: "FENCING_STALE_FENCE" })
  const owner2 = secondWinners[0].owner
  expect(owner1.generation).toBe(1)

  const events = []
  setStandaloneLedgerBarrierHooksForTests({
    beforeDirectoryOpen(context) { events.push(context.phase + ":open") },
    beforeDirectorySync(context) {
      events.push(context.phase + ":before-sync")
      if (context.phase !== "transaction") return
      const probe = new Database(join(directory, "workspace-tools.sqlite"), { readonly: true })
      try {
        const row = probe.query("SELECT value FROM kv WHERE key LIKE 'fencing:v1:owner:%'").get()
        const owner = row ? JSON.parse(String(row.value)) : null
        events.push(owner?.generation === 3 ? "owner-committed" : "owner-missing")
      } finally { probe.close() }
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
  let authority = await openFencedAuthority(directory, { scope })
  const owner3 = await authority.claimOwner({ expectedGeneration: 2, ownerNonce: "parent-n3", now: 3000 })
  events.push("claim-ack")
  expect(owner3.generation).toBe(3)
  expect(owner3.previousOwnerDigest).toBe(digestValue(owner2))
  expect(events).toEqual([
    "transaction:open", "transaction:before-sync", "owner-committed",
    "transaction:sync-start", "transaction:sync-end", "transaction:closed", "claim-ack",
  ])
  await authority.close()
  setStandaloneLedgerBarrierHooksForTests(undefined)

  authority = await openFencedAuthority(directory, { scope })
  expect((await authority.readOwner()).generation).toBe(3)
  const before = await hashLedger(directory)
  await expect(authority.claimOwner({ expectedGeneration: 2, ownerNonce: "lower", now: 4000 }))
    .rejects.toBeInstanceOf(StaleFenceError)
  await expect(authority.claimOwner({ expectedGeneration: 0, ownerNonce: "reset", now: 4000 }))
    .rejects.toBeInstanceOf(StaleFenceError)
  await expect(authority.commit(fenceOf(owner2), tx => tx.put("fencing:v1:reuse-probe", "forbidden")))
    .rejects.toBeInstanceOf(StaleFenceError)
  expect(await hashLedger(directory)).toBe(before)
  expect((await authority.readOwner()).generation).toBe(3)

  const foreign = await openFencedAuthority(directory, { scope: "synthetic-scope-foreign" })
  await expect(foreign.commit(fenceOf(owner3), tx => tx.put("fencing:v1:foreign-probe", "forbidden")))
    .rejects.toBeInstanceOf(StaleFenceError)
  await foreign.close()
  const owner4 = await authority.claimOwner({ expectedGeneration: 3, ownerNonce: "parent-n4", now: 5000 })
  expect(owner4.generation).toBe(4)
  await expect(authority.commit(fenceOf(owner3), tx => tx.put("fencing:v1:reuse-probe", "forbidden")))
    .rejects.toBeInstanceOf(StaleFenceError)
  const owners = await authority.read(tx => tx.list({ prefix: "fencing:v1:owner:", limit: 10 }))
  expect(owners.size).toBe(1)
  expect((await authority.readOwner()).generation).toBe(4)
  await authority.close()
})

test("T2 kills a child at W0-W5 and the successor reconciles without duplicate prompt, usage, PUT, charge or wake", async () => {
  for (const [index, window] of ["W0", "W1", "W2", "W3", "W4", "W5"].entries()) {
    const root = await newRoot("fencing-t2-" + window.toLowerCase() + "-")
    const stateDir = await privateDir(root, "state")
    const adapterRoot = await privateDir(root, "adapters")
    const workspaceRoot = await privateDir(root, "workspace")
    const scope = "synthetic-scope-t2-" + window
    await provisionFencedAuthority(stateDir)
    const seed = await seedWorkspace(workspaceRoot)
    const baseWrites = seed.writes
    const requestPath = join(root, "request.json")
    const readyPath = join(root, "ready.json")
    await writeJson(requestPath, {
      mode: "turn-window", window, directory: stateDir, scope, adapterRoot, workspaceRoot,
      readyPath, turn: baseTurn(seed.created.revisionID, index + 1),
    })
    const child = spawnFixtureChild(requestPath)
    const ready = await waitForJson(readyPath, child)
    if (ready.error) {
      child.kill("SIGKILL")
      await child.exited
      throw new Error(window + " child failed: " + ready.error + " " + await childStderr(child))
    }
    expect(ready.clockNow).toBe(TURN_NOW)
    let authority
    let successorFence
    // W5 pauses the child at the W1 hook (reserve/fence committed before dispatch markers)
    // while a successor allocates generation+1, then kills it; T3 covers a paused old process
    // resuming stale writes after takeover.
    if (window === "W5") {
      authority = await openFencedAuthority(stateDir, { scope })
      const owner = await authority.claimOwner({ expectedGeneration: 1, ownerNonce: "successor-W5", now: TURN_NOW + 60000 })
      successorFence = fenceOf(owner)
      expect(owner.generation).toBe(2)
      child.kill("SIGKILL")
      await child.exited
      expect(child.signalCode).toBe("SIGKILL")
    } else {
      child.kill("SIGKILL")
      await child.exited
      expect(child.signalCode).toBe("SIGKILL")
      authority = await openFencedAuthority(stateDir, { scope })
      const owner = await authority.claimOwner({ expectedGeneration: 1, ownerNonce: "successor-" + window, now: TURN_NOW + 60000 })
      successorFence = fenceOf(owner)
      expect(owner.generation).toBe(2)
    }
    try {
      const promptAdapter = createPromptAdapter(authority, { directory: adapterRoot })
      const wsApi = createFileWorkspaceApi(workspaceRoot)
      const stowAdapter = createStowAdapter(authority, wsApi)
      const usageAdapter = createUsageAdapter(authority)
      const providerAdapter = createProviderAdapter(authority, { directory: adapterRoot, idempotentReadback: false })
      const adapters = {
        prompt: promptAdapter, "workspace-edit": stowAdapter, usage: usageAdapter, "provider-charge": providerAdapter,
      }
      const rowsBeforeSweep = entries(await authority.readSettingsRows())
      const writesBeforeSweep = wsApi.state().writes
      const promptsBeforeSweep = clone(promptAdapter.state().prompts)
      const sweep = await startupSweep(authority, successorFence, adapters)
      for (const adapter of Object.values(adapters)) expect(adapter.counters().dispatches).toBe(0)
      expect(entries(await authority.readSettingsRows())).toEqual(rowsBeforeSweep)
      expect(wsApi.state().writes).toBe(writesBeforeSweep)
      expect(promptAdapter.state().prompts).toEqual(promptsBeforeSweep)

      let reconciled
      if (window === "W1" || window === "W5") {
        reconciled = await resolveNotDispatchedOperation(authority, successorFence, {
          operationID: "res-t2", conversationID: "conv-t2", now: TURN_NOW + 120000,
        })
      } else {
        if (window === "W2") {
          await expect(resolveNotDispatchedOperation(authority, successorFence, {
            operationID: "res-t2", conversationID: "conv-t2", now: TURN_NOW + 120000,
          })).rejects.toBeInstanceOf(FencingPreconditionError)
        }
        reconciled = await reconcileOperation(authority, successorFence, adapters, {
          operationID: "res-t2", conversationID: "conv-t2", now: TURN_NOW + 120000,
        })
      }
      for (const adapter of Object.values(adapters)) expect(adapter.counters().dispatches).toBe(0)

      const rows = await authority.readSettingsRows()
      const promptCount = Object.keys(promptAdapter.state().prompts).length
      const providerAccepts = providerAdapter.state().accepts.length
      const wsState = wsApi.state()
      const head = await readWorkspaceHead(wsApi)
      const wake = await authority.getWake("res-t2")
      const conversationState = await authority.getConversationState()
      const effects = await authority.listOperationEffects("res-t2")
      const providerEffect = await authority.getEffect("provider-charge", "res-t2")

      if (window === "W0") {
        expect(sweep.counts).toEqual({ total: 0, committed: 0, notStarted: 0, unknown: 0, failed: 0 })
        expect(reconciled.changes).toEqual([])
        expect(reconciled.receipt).toBeNull()
        expect(effects).toEqual([])
        expect(rows.size).toBe(0)
        expect(promptCount).toBe(0)
        expect(providerAccepts).toBe(0)
        expect(wsState.writes).toBe(baseWrites)
        expect(head.revisionID).toBe(seed.created.revisionID)
        expect(wake).toBeNull()
        expect(conversationState).toBeNull()
      } else if (window === "W1" || window === "W5") {
        expect(sweep.counts).toEqual({ total: 4, committed: 0, notStarted: 0, unknown: 4, failed: 0 })
        expect(reconciled.changes).toHaveLength(4)
        expect(reconciled.receipt).not.toBeNull()
        expect(reconciled.receipt?.settled).toBe(false)
        expect(reconciled.retirement).not.toBeNull()
        expect(effects.every(effect => effect.state === "failed" && effect.failure?.provedNotAccepted === true)).toBe(true)
        expect([...rows.keys()]).toEqual(["reservation-retired:" + JSON.stringify(["conv-t2", "res-t2"])])
        expect(reconciled.resolved).toBe(true)
        expect(promptCount).toBe(0)
        expect(providerAccepts).toBe(0)
        expect(wsState.writes).toBe(baseWrites)
        expect(head.revisionID).toBe(seed.created.revisionID)
        expect(wake?.status).toBe("failed")
        expect(conversationState?.phase).toBe("failed")
        const replayResolution = await resolveNotDispatchedOperation(authority, successorFence, {
          operationID: "res-t2", conversationID: "conv-t2", now: TURN_NOW + 180000,
        })
        expect(replayResolution.changes).toEqual([])
        expect(replayResolution.receipt).toEqual(reconciled.receipt)
        expect(entries(await authority.readSettingsRows())).toEqual(entries(rows))
      } else if (window === "W2") {
        expect(sweep.counts).toEqual({ total: 4, committed: 0, notStarted: 0, unknown: 4, failed: 0 })
        expect(reconciled.changes).toHaveLength(4)
        expect(reconciled.receipt).toBeNull()
        expect(effects.every(effect => effect.state === "unknown")).toBe(true)
        expect([...rows.keys()]).toEqual(["reservation:conv-t2"])
        expect(promptCount).toBe(0)
        expect(providerAccepts).toBe(0)
        expect(wsState.writes).toBe(baseWrites)
        expect(head.revisionID).toBe(seed.created.revisionID)
        expect(wake?.status).toBe("unknown")
        expect(conversationState?.phase).toBe("unknown")
        expect(providerEffect).toMatchObject({ kind: "provider-charge", operationID: "res-t2", state: "unknown" })
      } else if (window === "W3") {
        expect(sweep.counts).toEqual({ total: 4, committed: 3, notStarted: 0, unknown: 1, failed: 0 })
        expect(reconciled.changes).toHaveLength(4)
        expect(reconciled.receipt).toBeNull()
        expect(effects.filter(effect => effect.kind !== "provider-charge").every(effect => effect.state === "committed")).toBe(true)
        expect(effects.find(effect => effect.kind === "provider-charge")?.state).toBe("unknown")
        const promptRow = rows.get("usage-source:" + JSON.stringify(["conv-t2", "ses-t2", "evt-t2"]))
        expect(promptRow).toMatchObject({ date: TURN_DATE, costUSD: 0.01, input: 2, output: 1 })
        expect(rows.get("usage:" + TURN_DATE + ":conv-t2")).toMatchObject({ costUSD: 0.01, input: 2, output: 1, sourced: true })
        expect(rows.has("reservation-retired:" + JSON.stringify(["conv-t2", "res-t2"]))).toBe(false)
        expect([...rows.keys()].filter(key => key.startsWith("usage-source:")).length).toBe(1)
        expect([...rows.keys()].filter(key => key.startsWith("usage:")).length).toBe(1)
        expect([...rows.keys()].filter(key => key.startsWith("reservation:")).length).toBe(1)
        expect(promptCount).toBe(1)
        expect(providerAccepts).toBe(1)
        expect(wsState.writes).toBe(writesBeforeSweep)
        expect(wsState.writes).toBeGreaterThan(baseWrites)
        expect(head.revisionID).toBe(turnUuid(index + 1))
        expect(new TextDecoder().decode((await readWorkspaceFile(wsApi, head.revisionID, "README.md")).data)).toBe("edited\n")
        expect(wake?.status).toBe("unknown")
        expect(conversationState?.phase).toBe("unknown")
        expect(providerEffect).toMatchObject({ kind: "provider-charge", operationID: "res-t2", state: "unknown" })
      } else {
        expect(sweep.counts).toEqual({ total: 4, committed: 4, notStarted: 0, unknown: 0, failed: 0 })
        for (const adapter of Object.values(adapters)) expect(adapter.counters().readbacks).toBe(0)
        expect(reconciled.changes).toEqual([])
        expect(reconciled.receipt).toEqual(ready.receipt)
        expect(await authority.readOperationReceipt("res-t2", "conv-t2")).toEqual(ready.receipt)
        expect(effects.every(effect => effect.state === "committed")).toBe(true)
        expect(rows.has("reservation:conv-t2")).toBe(false)
        expect(rows.has("reservation-retired:" + JSON.stringify(["conv-t2", "res-t2"]))).toBe(true)
        expect([...rows.keys()].filter(key => key.startsWith("usage-source:")).length).toBe(1)
        expect([...rows.keys()].filter(key => key.startsWith("usage:")).length).toBe(1)
        expect([...rows.keys()].filter(key => key.startsWith("reservation-retired:")).length).toBe(1)
        expect(rows.get("usage:" + TURN_DATE + ":conv-t2")).toMatchObject({ costUSD: 0.01, input: 2, output: 1 })
        expect(promptCount).toBe(1)
        expect(providerAccepts).toBe(1)
        expect(wsState.writes).toBe(writesBeforeSweep)
        expect(head.revisionID).toBe(turnUuid(index + 1))
        expect(wake?.status).toBe("settled")
        expect(conversationState?.phase).toBe("idle")
      }
    } finally {
      await authority.close()
    }
  }
})

test("T3 refuses stale direct writes with typed errors and unchanged inventories; unwrapped store is the W10 negative control", async () => {
  const root = await newRoot("fencing-t3-")
  const stateDir = await privateDir(root, "state")
  const adapterRoot = await privateDir(root, "adapters")
  const workspaceRoot = await privateDir(root, "workspace")
  const scope = "synthetic-scope-t3"
  await provisionFencedAuthority(stateDir)
  const seed = await seedWorkspace(workspaceRoot)
  const requestPath = join(root, "request.json")
  const readyPath = join(root, "ready.json")
  const triggerPath = join(root, "trigger")
  const resultPath = join(root, "result.json")
  await writeJson(requestPath, {
    mode: "stale-holder", directory: stateDir, scope, workspaceRoot, adapterRoot,
    baseRevision: seed.created.revisionID, conversationID: "conv-old", reservationID: "res-old",
    turn: { now: TURN_NOW }, readyPath, triggerPath, resultPath,
  })
  const child = spawnFixtureChild(requestPath)
  let authority
  try {
    const ready = await waitForJson(readyPath, child)
    expect(ready.clockNow).toBe(TURN_NOW)
    expect(ready.fence).toMatchObject({ scope, generation: 1 })
    expect(ready.grant).toMatchObject({ ok: true, reservationID: "res-old" })
    expect(ready.grant.date).toMatch(/^\d{4}-\d{2}-\d{2}$/)
    expect(typeof ready.headEtag).toBe("string")

    authority = await openFencedAuthority(stateDir, { scope })
    const replacementOwner = await authority.claimOwner({
      expectedGeneration: 1, ownerNonce: "successor-t3", now: TURN_NOW + 60000,
    })
    const newFence = fenceOf(replacementOwner)
    expect(replacementOwner.generation).toBe(2)
    await beginOperation(authority, newFence, {
      conversationID: "conv-new", reservationID: "res-new", costUSD: 0.5, budgetUSD: 1,
      effects: [{ kind: "provider-charge", operationID: "res-new", request: { replacement: true }, lookup: { amount: 1 } }],
      sessionID: "ses-new", now: TURN_NOW + 60000,
    })
    await authority.markDispatched(newFence, { kind: "provider-charge", operationID: "res-new" }, { now: TURN_NOW + 60000 })
    await authority.completeEffect(newFence, { kind: "provider-charge", operationID: "res-new" },
      { result: { replacement: true } }, { now: TURN_NOW + 60000 })
    const replacementReceipt = await authority.readOperationReceipt("res-new", "conv-new")
    const replacementEffect = await authority.getEffect("provider-charge", "res-new")
    const replacementWake = await authority.getWake("res-new")
    const replacementState = await authority.getConversationState()
    const workspaceApi = createFileWorkspaceApi(workspaceRoot)
    const before = {
      ledger: await hashLedger(stateDir),
      settings: entries(await authority.readSettingsRows()),
      workspace: clone(workspaceApi.state()),
      promptsExist: existsSync(join(adapterRoot, "prompts.json")),
    }
    expect(before.promptsExist).toBe(false)
    const replacementRows = before.settings.filter(([key]) => key.includes("conv-new"))
    expect(replacementRows.length).toBeGreaterThan(0)

    await writeFile(triggerPath, "go\n", { mode: 0o600 })
    const exitCode = await child.exited
    if (exitCode !== 0) throw new Error("stale holder child failed: " + (await childStderr(child)))
    const result = await readJson(resultPath)
    expect(result.error).toBeUndefined()
    expect(result.attempts.map(attempt => attempt.name)).toEqual([
      "commit-direct", "settings-usage", "settings-release", "stow-head-put", "stow-edit", "prompt", "effect-complete",
    ])
    for (const attempt of result.attempts) {
      expect(attempt.rejected).toBe(true)
      expect(attempt.code).toBe("FENCING_STALE_FENCE")
    }
    expect(result.readback.settingsKeys).toContain("reservation:conv-old")
    expect(result.readback.settingsKeys).toContain("reservation:conv-new")
    expect(result.readback.hold).toMatchObject({
      conversationID: "conv-old", reservationID: "res-old", date: ready.grant.date, costUSD: 0.25,
    })
    expect(result.readback.effects).toEqual([{ kind: "prompt", operationID: "res-old", state: "intent" }])

    expect(await hashLedger(stateDir)).toBe(before.ledger)
    expect(entries(await authority.readSettingsRows())).toEqual(before.settings)
    expect(workspaceApi.state()).toEqual(before.workspace)
    expect(existsSync(join(adapterRoot, "prompts.json"))).toBe(false)
    expect(await authority.getEffect("provider-charge", "res-new")).toEqual(replacementEffect)
    expect(await authority.getWake("res-new")).toEqual(replacementWake)
    expect(await authority.getConversationState()).toEqual(replacementState)
    expect(await authority.readOperationReceipt("res-new", "conv-new")).toEqual(replacementReceipt)
    expect(await authority.read(tx => tx.get("fencing:v1:stale-probe"))).toBeUndefined()

    const legacyRows = new Map()
    const legacyStorage = {
      async transaction(callback) {
        const tx = {
          async get(key) { return legacyRows.get(key) },
          async list({ prefix = "", limit = 256 } = {}) {
            return new Map([...legacyRows].filter(([key]) => key.startsWith(prefix)).slice(0, limit))
          },
          async put(key, value) { legacyRows.set(key, value) },
          async delete(key) { const existed = legacyRows.has(key); legacyRows.delete(key); return existed },
        }
        return callback(tx)
      },
    }
    const legacyReserve = await handleSettingsAccountingRequest(requestJson("/usage/reserve", {
      conversationID: "conv-legacy", reservationID: "res-legacy", costUSD: 0.1,
    }), legacyStorage, {})
    expect(legacyReserve.status).toBe(200)
    const legacyDate = (await legacyReserve.json()).date
    const legacyUsage = await handleSettingsAccountingRequest(requestJson("/usage", {
      conversationID: "conv-legacy", sessionID: "ses-legacy", sourceID: "evt-legacy", date: legacyDate,
      costUSD: 0.01, input: 1, output: 1, generation: 1, ownerNonce: "retired",
    }), legacyStorage, {})
    expect(legacyUsage.status).toBe(200)
    const legacyRelease = await handleSettingsAccountingRequest(requestJson("/usage/release", {
      conversationID: "conv-legacy", reservationID: "res-legacy", date: legacyDate,
      generation: 1, ownerNonce: "retired",
    }), legacyStorage, {})
    expect(legacyRelease.status).toBe(200)
    expect(legacyRows.has("usage-source:" + JSON.stringify(["conv-legacy", "ses-legacy", "evt-legacy"]))).toBe(true)
    expect(legacyRows.has("reservation:conv-legacy")).toBe(false)
    expect(legacyRows.has("reservation-retired:" + JSON.stringify(["conv-legacy", "res-legacy"]))).toBe(true)
  } finally {
    if (child.exitCode === null && !child.signalCode) child.kill("SIGKILL")
    await child.exited
    await authority?.close()
  }
})

test("T4 rejects late acknowledgements and retired accounting while keeping unknown cost held across reopen", async () => {
  const root = await newRoot("fencing-t4-")
  const stateDir = await privateDir(root, "state")
  const adapterRoot = await privateDir(root, "adapters")
  const scope = "synthetic-scope-t4"
  await provisionFencedAuthority(stateDir)
  let authority = await openFencedAuthority(stateDir, { scope })
  const owner1 = await authority.claimOwner({ expectedGeneration: 0, ownerNonce: "old-t4", now: TURN_NOW })
  const oldFence = fenceOf(owner1)
  const promptAdapter = createPromptAdapter(authority, { directory: adapterRoot })
  await beginOperation(authority, oldFence, {
    conversationID: "conv-old", reservationID: "res-old", costUSD: 0.1, budgetUSD: 1,
    effects: [{
      kind: "prompt", operationID: "res-old",
      request: { sessionID: "ses-old", messageID: "msg_res-old", text: "old prompt" },
      lookup: { sessionID: "ses-old", messageID: "msg_res-old" },
    }],
    sessionID: "ses-old", now: TURN_NOW,
  })
  await authority.markDispatched(oldFence, { kind: "prompt", operationID: "res-old" }, { now: TURN_NOW })
  const oldRecord = await authority.getEffect("prompt", "res-old")
  await promptAdapter.dispatch(oldFence, oldRecord, { sessionID: "ses-old", text: "old prompt" })
  expect(Object.keys(promptAdapter.state().prompts)).toEqual(["msg_res-old"])

  const owner2 = await authority.claimOwner({ expectedGeneration: 1, ownerNonce: "succ-t4", now: TURN_NOW + 60000 })
  const newFence = fenceOf(owner2)
  await beginOperation(authority, newFence, {
    conversationID: "conv-new", reservationID: "res-new", costUSD: 0.5, budgetUSD: 1,
    effects: [{ kind: "provider-charge", operationID: "res-new", request: { replacement: true }, lookup: { amount: 1 } }],
    sessionID: "ses-new", now: TURN_NOW + 60000,
  })
  await authority.markDispatched(newFence, { kind: "provider-charge", operationID: "res-new" }, { now: TURN_NOW + 60000 })
  await authority.completeEffect(newFence, { kind: "provider-charge", operationID: "res-new" },
    { result: { replacement: true } }, { now: TURN_NOW + 60000 })
  const replacementBefore = {
    rows: entries(await authority.readSettingsRows()),
    state: await authority.getConversationState(),
    wake: await authority.getWake("res-new"),
    effect: await authority.getEffect("provider-charge", "res-new"),
    receipt: await authority.readOperationReceipt("res-new", "conv-new"),
  }

  await expect(authority.completeEffect(oldFence, { kind: "prompt", operationID: "res-old" }, {
    result: { late: true }, evidence: { late: true },
  })).rejects.toBeInstanceOf(StaleFenceError)
  await expect(authority.settingsRequest(oldFence, requestJson("/usage/release", {
    conversationID: "conv-old", reservationID: "res-old", date: "2026-12-17",
  }))).rejects.toBeInstanceOf(StaleFenceError)
  expect(entries(await authority.readSettingsRows())).toEqual(replacementBefore.rows)
  expect(await authority.getConversationState()).toEqual(replacementBefore.state)
  expect(await authority.getWake("res-new")).toEqual(replacementBefore.wake)
  expect(await authority.getEffect("provider-charge", "res-new")).toEqual(replacementBefore.effect)
  expect(await authority.readOperationReceipt("res-new", "conv-new")).toEqual(replacementBefore.receipt)
  expect((await authority.getEffect("prompt", "res-old")).state).toBe("dispatched")

  const reconciled = await reconcileOperation(authority, newFence, { prompt: promptAdapter }, {
    operationID: "res-old", conversationID: "conv-old", now: TURN_NOW + 120000,
  })
  expect(reconciled.effects.find(effect => effect.kind === "prompt")?.state).toBe("committed")
  expect(reconciled.effects.find(effect => effect.kind === "prompt")?.reconciledBy).toEqual(newFence)
  const rowsAfterReconcile = entries(await authority.readSettingsRows())
  const replay = await reconcileOperation(authority, newFence, { prompt: promptAdapter }, {
    operationID: "res-old", conversationID: "conv-old", now: TURN_NOW + 180000,
  })
  expect(replay.changes).toEqual([])
  expect(entries(await authority.readSettingsRows())).toEqual(rowsAfterReconcile)
  expect(Object.keys(promptAdapter.state().prompts)).toEqual(["msg_res-old"])
  expect(rowsAfterReconcile.find(([key]) => key === "reservation:conv-old")?.[1]).toMatchObject({
    conversationID: "conv-old", reservationID: "res-old", costUSD: 0.1,
  })
  await expect(authority.completeEffect(oldFence, { kind: "prompt", operationID: "res-old" }, {
    result: { diverges: true },
  })).rejects.toBeInstanceOf(StaleFenceError)

  const reserve = await authority.settingsRequest(newFence, requestJson("/usage/reserve", {
    conversationID: "conv-usage", reservationID: "res-usage", costUSD: 0.1,
  }))
  expect(reserve.status).toBe(200)
  expect(Date.now()).toBe(TURN_NOW)
  const grant = await reserve.json()
  expect(grant.date).toBe(TURN_DATE)
  const usageBody = {
    conversationID: "conv-usage", sessionID: "ses-usage", sourceID: "evt-usage", date: grant.date,
    costUSD: 0.01, input: 2, output: 1,
  }
  expect((await authority.settingsRequest(newFence, requestJson("/usage", usageBody))).status).toBe(200)
  expect((await authority.settingsRequest(newFence, requestJson("/usage", usageBody))).status).toBe(200)
  const afterUsage = entries(await authority.readSettingsRows())
  expect(afterUsage.find(([key]) => key.startsWith("usage-source:"))?.[1]).toMatchObject({ date: grant.date, costUSD: 0.01 })
  expect(afterUsage.filter(([key]) => key.startsWith("usage-source:")).length).toBe(1)
  expect(afterUsage.find(([key]) => key === "usage:" + grant.date + ":conv-usage")?.[1])
    .toMatchObject({ costUSD: 0.01, input: 2, output: 1 })
  expect(afterUsage.filter(([key]) => key.startsWith("usage:")).length).toBe(1)

  const wrongDate = await authority.settingsRequest(newFence, requestJson("/usage/release", {
    conversationID: "conv-usage", reservationID: "res-usage", date: "2000-01-01",
  }))
  expect(wrongDate.status).toBe(409)
  expect(entries(await authority.readSettingsRows())).toEqual(afterUsage)
  await expect(authority.settingsRequest(oldFence, requestJson("/usage/release", {
    conversationID: "conv-usage", reservationID: "res-usage", date: grant.date,
  }))).rejects.toBeInstanceOf(StaleFenceError)
  expect(entries(await authority.readSettingsRows())).toEqual(afterUsage)
  expect((await authority.settingsRequest(newFence, requestJson("/usage/release", {
    conversationID: "conv-usage", reservationID: "res-usage", date: grant.date,
  }))).status).toBe(200)
  expect((await authority.settingsRequest(newFence, requestJson("/usage", usageBody))).status).toBe(200)
  const settledRows = entries(await authority.readSettingsRows())
  expect(settledRows.find(([key]) => key === "usage:" + grant.date + ":conv-usage")?.[1])
    .toMatchObject({ costUSD: 0.01, input: 2, output: 1 })
  expect(settledRows.filter(([key]) => key.startsWith("usage-source:")).length).toBe(1)
  expect(settledRows.filter(([key]) => key.startsWith("usage:")).length).toBe(1)

  const provider = createProviderAdapter(authority, { directory: adapterRoot, idempotentReadback: false, failAfterAccept: true })
  await beginOperation(authority, newFence, {
    conversationID: "conv-unknown", reservationID: "res-unknown", costUSD: 0.2, budgetUSD: 1,
    effects: [{ kind: "provider-charge", operationID: "res-unknown", request: { amount: 4 }, lookup: { amount: 4 } }],
    sessionID: "ses-unknown", now: TURN_NOW + 180000,
  })
  await authority.markDispatched(newFence, { kind: "provider-charge", operationID: "res-unknown" }, { now: TURN_NOW + 180000 })
  const unknownRecord = await authority.getEffect("provider-charge", "res-unknown")
  await expect(provider.dispatch(newFence, unknownRecord, { amount: 4 })).rejects.toThrow(/connection lost after accept/)
  expect(provider.state().accepts).toHaveLength(1)
  const unknownRowsBeforeClose = entries(await authority.readSettingsRows())
  await authority.close()

  authority = await openFencedAuthority(stateDir, { scope })
  expect(await authority.readOwner()).toMatchObject({ generation: 2, state: "active" })
  const reopenedRows = await authority.readSettingsRows()
  expect(reopenedRows.has("reservation:conv-unknown")).toBe(true)
  expect(reopenedRows.has("reservation-retired:" + JSON.stringify(["conv-unknown", "res-unknown"]))).toBe(false)
  expect(entries(reopenedRows)).toEqual(unknownRowsBeforeClose)
  const unknownProvider = createProviderAdapter(authority, { directory: adapterRoot, idempotentReadback: false })
  const unknownSweep = await startupSweep(authority, newFence, { "provider-charge": unknownProvider })
  const unknownSweepEntry = unknownSweep.entries.find(entry => entry.operationID === "res-unknown")
  expect(unknownSweepEntry?.classification).toBe("unknown")
  const unknownReconcile = await reconcileOperation(authority, newFence, { "provider-charge": unknownProvider }, {
    operationID: "res-unknown", conversationID: "conv-unknown", now: TURN_NOW + 240000,
  })
  expect(unknownReconcile.effects[0]?.state).toBe("unknown")
  expect(unknownReconcile.receipt).toBeNull()
  expect((await authority.readSettingsRows()).has("reservation:conv-unknown")).toBe(true)
  expect((await authority.readSettingsRows()).has("usage:" + TURN_DATE + ":conv-unknown")).toBe(false)
  expect(provider.state().accepts).toHaveLength(1)
  await authority.close()
})
