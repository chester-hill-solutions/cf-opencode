import { afterEach, beforeEach, expect, setSystemTime, test } from "bun:test"
import { join } from "node:path"
import { applyWorkspaceEdits, readWorkspaceHead, readWorkspaceRevision } from "../../../runtime/stow/workspace.mjs"
import {
  beginOperation, digestValue, openFencedAuthority, provisionFencedAuthority, reconcileOperation, startupSweep,
} from "./fencing-reference.mjs"
import {
  createFileWorkspaceApi, createPromptAdapter, createProviderAdapter, createStowAdapter, createUsageAdapter, runTurn,
} from "./fencing-reference-adapters.mjs"
import {
  cleanupRoots, entries, fenceOf, newRoot, privateDir, requestJson, seedWorkspace, writeJson,
} from "./fencing-reference-test-helpers.mjs"

afterEach(async () => {
  setSystemTime()
  await cleanupRoots()
})

const TURN_DATE = "2026-12-17"
const TURN_NOW = Date.parse(TURN_DATE + "T12:00:00.000Z")

// Pin test-process time so Settings usage retention validation cannot depend on real Date.now.
beforeEach(() => setSystemTime(new Date(TURN_NOW)))

async function firstOwner(authority, nonce) {
  const owner = await authority.claimOwner({ expectedGeneration: 0, ownerNonce: nonce, now: TURN_NOW })
  return fenceOf(owner)
}

async function assertHeldUnknown(authority, operationID, conversationID, beforeRows) {
  expect(entries(await authority.readSettingsRows())).toEqual(beforeRows)
  expect(beforeRows.some(([key]) => key === "reservation:" + conversationID)).toBe(true)
  expect(beforeRows.some(([key]) => key.startsWith("reservation-retired:"))).toBe(false)
}

test("readback mismatch keeps conflicting artifacts unknown and holds held for every adapter and request-digest drift", async () => {
  {
    const root = await newRoot("fencing-readback-prompt-")
    const stateDir = await privateDir(root, "state")
    const adapterRoot = await privateDir(root, "adapters")
    const scope = "synthetic-scope-readback-prompt"
    await provisionFencedAuthority(stateDir)
    const authority = await openFencedAuthority(stateDir, { scope })
    try {
      const fence1 = await firstOwner(authority, "old-p")
      const operationID = "op-mismatch-prompt"
      const conversationID = "conv-mismatch-prompt"
      const messageID = "msg_" + operationID
      await beginOperation(authority, fence1, {
        conversationID, reservationID: operationID, costUSD: 0.1, budgetUSD: 1,
        effects: [{
          kind: "prompt", operationID,
          request: { sessionID: "ses-real", messageID, text: "real prompt" },
          lookup: { sessionID: "ses-real", messageID },
        }],
        sessionID: "ses-real", now: TURN_NOW,
      })
      await authority.markDispatched(fence1, { kind: "prompt", operationID }, { now: TURN_NOW })
      await writeJson(join(adapterRoot, "prompts.json"), {
        prompts: {
          [messageID]: {
            sessionID: "ses-other", textDigest: digestValue("other prompt"), acceptedAt: 1,
            requestDigest: digestValue({ sessionID: "ses-other", messageID, text: "other prompt" }),
          },
        },
      })
      const fence2 = fenceOf(await authority.claimOwner({
        expectedGeneration: 1, ownerNonce: "new-p", now: TURN_NOW + 60000,
      }))
      const adapter = createPromptAdapter(authority, { directory: adapterRoot })
      const beforeRows = entries(await authority.readSettingsRows())
      const sweep = await startupSweep(authority, fence2, { prompt: adapter })
      const entry = sweep.entries.find(item => item.operationID === operationID)
      expect(entry?.classification).toBe("unknown")
      expect(entry?.observation?.reason).toBe("prompt readback mismatch")
      const rec = await reconcileOperation(authority, fence2, { prompt: adapter }, {
        operationID, conversationID, now: TURN_NOW + 120000,
      })
      expect(rec.receipt).toBeNull()
      expect(rec.effects[0]).toMatchObject({ kind: "prompt", operationID, state: "unknown" })
      await assertHeldUnknown(authority, operationID, conversationID, beforeRows)
      expect(adapter.counters().dispatches).toBe(0)
      expect(Object.keys(adapter.state().prompts)).toEqual([messageID])
    } finally {
      await authority.close()
    }
  }

  {
    const root = await newRoot("fencing-readback-provider-")
    const stateDir = await privateDir(root, "state")
    const adapterRoot = await privateDir(root, "adapters")
    const scope = "synthetic-scope-readback-provider"
    await provisionFencedAuthority(stateDir)
    const authority = await openFencedAuthority(stateDir, { scope })
    try {
      const fence1 = await firstOwner(authority, "old-c")
      const operationID = "op-mismatch-provider"
      const conversationID = "conv-mismatch-provider"
      await beginOperation(authority, fence1, {
        conversationID, reservationID: operationID, costUSD: 0.1, budgetUSD: 1,
        effects: [{
          kind: "provider-charge", operationID, request: { amount: 5 }, lookup: { amount: 5 },
        }],
        sessionID: "ses-c", now: TURN_NOW,
      })
      await authority.markDispatched(fence1, { kind: "provider-charge", operationID }, { now: TURN_NOW })
      const record = await authority.getEffect("provider-charge", operationID)
      await writeJson(join(adapterRoot, "provider.json"), {
        accepts: [],
        byKey: {
          [record.idempotencyKey]: {
            receipt: { accepted: true, operationID: "other-operation", amount: 99, chargeID: "charge-preseeded" },
            acceptedAt: 1, requestDigest: digestValue({ amount: 99 }),
          },
        },
      })
      const fence2 = fenceOf(await authority.claimOwner({
        expectedGeneration: 1, ownerNonce: "new-c", now: TURN_NOW + 60000,
      }))
      const adapter = createProviderAdapter(authority, { directory: adapterRoot, idempotentReadback: true })
      const beforeRows = entries(await authority.readSettingsRows())
      const sweep = await startupSweep(authority, fence2, { "provider-charge": adapter })
      const entry = sweep.entries.find(item => item.operationID === operationID)
      expect(entry?.classification).toBe("unknown")
      expect(entry?.observation?.reason).toBe("provider readback mismatch")
      const rec = await reconcileOperation(authority, fence2, { "provider-charge": adapter }, {
        operationID, conversationID, now: TURN_NOW + 120000,
      })
      expect(rec.receipt).toBeNull()
      expect(rec.effects[0]).toMatchObject({ kind: "provider-charge", operationID, state: "unknown" })
      await assertHeldUnknown(authority, operationID, conversationID, beforeRows)
      expect(adapter.counters().dispatches).toBe(0)
      expect(adapter.state().accepts).toHaveLength(0)
      expect(adapter.state().byKey[record.idempotencyKey]?.receipt.amount).toBe(99)
    } finally {
      await authority.close()
    }
  }

  {
    const root = await newRoot("fencing-readback-stow-")
    const stateDir = await privateDir(root, "state")
    const workspaceRoot = await privateDir(root, "workspace")
    const scope = "synthetic-scope-readback-stow"
    await provisionFencedAuthority(stateDir)
    const seed = await seedWorkspace(workspaceRoot)
    const authority = await openFencedAuthority(stateDir, { scope })
    try {
      const fence1 = await firstOwner(authority, "old-s")
      const operationID = "op-mismatch-stow"
      const conversationID = "conv-mismatch-stow"
      const candidateRevisionID = "22222222-2222-4222-8222-222222222222"
      await beginOperation(authority, fence1, {
        conversationID, reservationID: operationID, costUSD: 0.1, budgetUSD: 1,
        effects: [{
          kind: "workspace-edit", operationID,
          request: {
            expectedRevision: seed.created.revisionID, revisionID: candidateRevisionID,
            edits: [{ path: "README.md", data: "approved\n" }],
          },
          lookup: { parentRevision: seed.created.revisionID, revisionID: candidateRevisionID },
        }],
        sessionID: "ses-s", now: TURN_NOW,
      })
      await authority.markDispatched(fence1, { kind: "workspace-edit", operationID }, { now: TURN_NOW })
      const rawApi = createFileWorkspaceApi(workspaceRoot)
      const preexisting = await applyWorkspaceEdits(rawApi, seed.created.revisionID, [
        { path: "README.md", data: "tampered\n" },
      ], candidateRevisionID)
      expect(preexisting.status).toBe("committed")
      const writesBefore = rawApi.state().writes
      const fence2 = fenceOf(await authority.claimOwner({
        expectedGeneration: 1, ownerNonce: "new-s", now: TURN_NOW + 60000,
      }))
      const adapter = createStowAdapter(authority, rawApi)
      const beforeRows = entries(await authority.readSettingsRows())
      const sweep = await startupSweep(authority, fence2, { "workspace-edit": adapter })
      const entry = sweep.entries.find(item => item.operationID === operationID)
      expect(entry?.classification).toBe("unknown")
      expect(entry?.observation?.reason).toBe("workspace readback mismatch")
      const rec = await reconcileOperation(authority, fence2, { "workspace-edit": adapter }, {
        operationID, conversationID, now: TURN_NOW + 120000,
      })
      expect(rec.receipt).toBeNull()
      expect(rec.effects[0]).toMatchObject({ kind: "workspace-edit", operationID, state: "unknown" })
      await assertHeldUnknown(authority, operationID, conversationID, beforeRows)
      expect(adapter.counters().dispatches).toBe(0)
      expect(rawApi.state().writes).toBe(writesBefore)
      expect((await readWorkspaceHead(rawApi)).revisionID).toBe(candidateRevisionID)
      const candidate = await readWorkspaceRevision(rawApi, candidateRevisionID)
      expect(new TextDecoder().decode(candidate.files[0].data)).toBe("tampered\n")
    } finally {
      await authority.close()
    }
  }

  {
    const root = await newRoot("fencing-readback-usage-")
    const stateDir = await privateDir(root, "state")
    const scope = "synthetic-scope-readback-usage"
    await provisionFencedAuthority(stateDir)
    const authority = await openFencedAuthority(stateDir, { scope })
    try {
      const fence1 = await firstOwner(authority, "old-u")
      const operationID = "op-mismatch-usage"
      const conversationID = "conv-mismatch-usage"
      const request = {
        conversationID, sessionID: "ses-u", sourceID: "evt-u", date: TURN_DATE,
        costUSD: 0.01, input: 2, output: 1,
      }
      await beginOperation(authority, fence1, {
        conversationID, reservationID: operationID, costUSD: 0.1, budgetUSD: 1,
        effects: [{ kind: "usage", operationID, request, lookup: { ...request } }],
        sessionID: "ses-u", now: TURN_NOW,
      })
      await authority.markDispatched(fence1, { kind: "usage", operationID }, { now: TURN_NOW })
      const preexisting = await authority.settingsRequest(fence1, requestJson("/usage", {
        ...request, costUSD: 0.99,
      }))
      expect(preexisting.status).toBe(200)
      const fence2 = fenceOf(await authority.claimOwner({
        expectedGeneration: 1, ownerNonce: "new-u", now: TURN_NOW + 60000,
      }))
      const adapter = createUsageAdapter(authority)
      const beforeRows = entries(await authority.readSettingsRows())
      expect(beforeRows.find(([key]) => key === "usage-source:" + JSON.stringify([conversationID, "ses-u", "evt-u"]))?.[1])
        .toMatchObject({ costUSD: 0.99 })
      const sweep = await startupSweep(authority, fence2, { usage: adapter })
      const entry = sweep.entries.find(item => item.operationID === operationID)
      expect(entry?.classification).toBe("unknown")
      expect(entry?.observation?.reason).toBe("usage readback mismatch")
      const rec = await reconcileOperation(authority, fence2, { usage: adapter }, {
        operationID, conversationID, now: TURN_NOW + 120000,
      })
      expect(rec.receipt).toBeNull()
      expect(rec.effects[0]).toMatchObject({ kind: "usage", operationID, state: "unknown" })
      await assertHeldUnknown(authority, operationID, conversationID, beforeRows)
      expect(adapter.counters().dispatches).toBe(0)
      expect(beforeRows.find(([key]) => key === "usage:" + TURN_DATE + ":" + conversationID)?.[1])
        .toMatchObject({ costUSD: 0.99 })
    } finally {
      await authority.close()
    }
  }

  {
    const root = await newRoot("fencing-readback-digest-")
    const stateDir = await privateDir(root, "state")
    const scope = "synthetic-scope-readback-digest"
    await provisionFencedAuthority(stateDir)
    const authority = await openFencedAuthority(stateDir, { scope })
    try {
      const fence1 = await firstOwner(authority, "old-d")
      const operationID = "op-mismatch-digest"
      const conversationID = "conv-mismatch-digest"
      await beginOperation(authority, fence1, {
        conversationID, reservationID: operationID, costUSD: 0.1, budgetUSD: 1,
        effects: [{ kind: "custom-effect", operationID, request: { do: "x" } }],
        sessionID: "ses-d", now: TURN_NOW,
      })
      await authority.markDispatched(fence1, { kind: "custom-effect", operationID }, { now: TURN_NOW })
      const effect = await authority.getEffect("custom-effect", operationID)
      const fence2 = fenceOf(await authority.claimOwner({
        expectedGeneration: 1, ownerNonce: "new-d", now: TURN_NOW + 60000,
      }))
      const fake = {
        kind: "custom-effect",
        capabilities: { idempotentReadback: true, provesNotStarted: true },
        async dispatch() { throw new Error("must not dispatch") },
        async readback() {
          return { status: "committed", result: { ok: true }, evidence: { source: "fake" }, requestDigest: "0".repeat(64) }
        },
      }
      expect(effect.requestDigest).not.toBe("0".repeat(64))
      const beforeRows = entries(await authority.readSettingsRows())
      const sweep = await startupSweep(authority, fence2, { "custom-effect": fake })
      const entry = sweep.entries.find(item => item.operationID === operationID)
      expect(entry?.classification).toBe("unknown")
      const rec = await reconcileOperation(authority, fence2, { "custom-effect": fake }, {
        operationID, conversationID, now: TURN_NOW + 120000,
      })
      expect(rec.receipt).toBeNull()
      expect(rec.effects[0]).toMatchObject({ kind: "custom-effect", operationID, state: "unknown" })
      await assertHeldUnknown(authority, operationID, conversationID, beforeRows)
    } finally {
      await authority.close()
    }
  }
})

test("point-in-time pre-check adapters advertise no not-started proof and absent artifacts stay unknown", async () => {
  const root = await newRoot("fencing-readback-boundary-")
  const stateDir = await privateDir(root, "state")
  const adapterRoot = await privateDir(root, "adapters")
  const workspaceRoot = await privateDir(root, "workspace")
  const scope = "synthetic-scope-readback-boundary"
  await provisionFencedAuthority(stateDir)
  const seed = await seedWorkspace(workspaceRoot)
  const authority = await openFencedAuthority(stateDir, { scope })
  try {
    const fence1 = await firstOwner(authority, "old-b")
    const operationID = "op-boundary"
    const conversationID = "conv-boundary"
    await beginOperation(authority, fence1, {
      conversationID, reservationID: operationID, costUSD: 0.1, budgetUSD: 1,
      effects: [
        {
          kind: "prompt", operationID,
          request: { sessionID: "ses-b", messageID: "msg_" + operationID, text: "boundary prompt" },
          lookup: { sessionID: "ses-b", messageID: "msg_" + operationID },
        },
        { kind: "provider-charge", operationID, request: { amount: 3 }, lookup: { amount: 3 } },
      ],
      sessionID: "ses-b", now: TURN_NOW,
    })
    await authority.markDispatched(fence1, { kind: "prompt", operationID }, { now: TURN_NOW })
    await authority.markDispatched(fence1, { kind: "provider-charge", operationID }, { now: TURN_NOW })
    const fence2 = fenceOf(await authority.claimOwner({
      expectedGeneration: 1, ownerNonce: "new-b", now: TURN_NOW + 60000,
    }))
    const promptAdapter = createPromptAdapter(authority, { directory: adapterRoot })
    const providerAdapter = createProviderAdapter(authority, { directory: adapterRoot, idempotentReadback: true })
    const usageAdapter = createUsageAdapter(authority)
    const stowAdapter = createStowAdapter(authority, createFileWorkspaceApi(workspaceRoot))
    for (const adapter of [promptAdapter, providerAdapter, usageAdapter, stowAdapter]) {
      expect(adapter.capabilities.idempotentReadback).toBe(true)
      expect(adapter.capabilities.provesNotStarted).toBe(false)
    }
    const adapters = {
      prompt: promptAdapter, "provider-charge": providerAdapter,
      usage: usageAdapter, "workspace-edit": stowAdapter,
    }
    const beforeRows = entries(await authority.readSettingsRows())
    const sweep = await startupSweep(authority, fence2, adapters)
    const entriesForOperation = sweep.entries.filter(entry => entry.operationID === operationID)
    expect(entriesForOperation).toHaveLength(2)
    for (const entry of entriesForOperation) expect(entry.classification).toBe("unknown")
    expect(sweep.counts.notStarted).toBe(0)
    const rec = await reconcileOperation(authority, fence2, adapters, {
      operationID, conversationID, now: TURN_NOW + 120000,
    })
    expect(rec.receipt).toBeNull()
    expect(rec.effects.every(effect => effect.state === "unknown")).toBe(true)
    expect(entries(await authority.readSettingsRows())).toEqual(beforeRows)
    expect(beforeRows.some(([key]) => key === "reservation:" + conversationID)).toBe(true)
    expect(beforeRows.some(([key]) => key.startsWith("reservation-retired:"))).toBe(false)
    for (const adapter of [promptAdapter, providerAdapter, usageAdapter, stowAdapter]) {
      expect(adapter.counters().dispatches).toBe(0)
    }
    expect(Object.keys(promptAdapter.state().prompts)).toEqual([])
    expect(providerAdapter.state().accepts).toHaveLength(0)
    expect(seed.api.state().writes).toBe(seed.writes)
  } finally {
    await authority.close()
  }
})

test("workspace readback preserves executable modes and JSON-normalized binary edits", async () => {
  {
    const root = await newRoot("fencing-workspace-mode-")
    const stateDir = await privateDir(root, "state")
    const workspaceRoot = await privateDir(root, "workspace")
    const scope = "synthetic-scope-workspace-mode"
    await provisionFencedAuthority(stateDir)
    const seed = await seedWorkspace(workspaceRoot, [
      { path: "run.sh", data: "#!/bin/sh\necho base\n", executable: true },
      { path: "README.md", data: "base\n" },
    ])
    const authority = await openFencedAuthority(stateDir, { scope })
    try {
      const fence = await firstOwner(authority, "mode-owner")
      const stowAdapter = createStowAdapter(authority, createFileWorkspaceApi(workspaceRoot))
      const candidateRevisionID = "33333333-3333-4333-8333-333333333333"
      const receipt = await runTurn(authority, fence, { "workspace-edit": stowAdapter }, {
        conversationID: "conv-ws-mode", reservationID: "op-ws-mode", sessionID: "ses-ws",
        date: TURN_DATE, now: TURN_NOW, costUSD: 0.1, budgetUSD: 1,
        workspaceEdit: {
          expectedRevision: seed.created.revisionID, revisionID: candidateRevisionID,
          edits: [{ path: "run.sh", data: "#!/bin/sh\necho edited\n" }],
        },
      })
      expect(receipt.settled).toBe(true)
      const effect = await authority.getEffect("workspace-edit", "op-ws-mode")
      expect(effect.state).toBe("committed")
      expect(effect.request.edits).toEqual([
        { path: "run.sh", data: "#!/bin/sh\necho edited\n" },
      ])
      const observation = await stowAdapter.readback(effect)
      expect(observation.status).toBe("committed")
      expect(observation.requestDigest).toBe(effect.requestDigest)
      const revision = await readWorkspaceRevision(createFileWorkspaceApi(workspaceRoot), candidateRevisionID)
      const run = revision.files.find(file => file.path === "run.sh")
      const readme = revision.files.find(file => file.path === "README.md")
      expect(run?.executable).toBe(true)
      expect(new TextDecoder().decode(run?.data)).toBe("#!/bin/sh\necho edited\n")
      expect(readme?.executable).toBe(false)
    } finally {
      await authority.close()
    }
  }

  {
    const root = await newRoot("fencing-workspace-binary-")
    const stateDir = await privateDir(root, "state")
    const workspaceRoot = await privateDir(root, "workspace")
    const scope = "synthetic-scope-workspace-binary"
    await provisionFencedAuthority(stateDir)
    const seed = await seedWorkspace(workspaceRoot)
    const authority = await openFencedAuthority(stateDir, { scope })
    try {
      const fence = await firstOwner(authority, "binary-owner")
      const stowAdapter = createStowAdapter(authority, createFileWorkspaceApi(workspaceRoot))
      const binary = new Uint8Array([0, 255, 13, 10, 1, 2])
      const candidateRevisionID = "44444444-4444-4444-8444-444444444444"
      const receipt = await runTurn(authority, fence, { "workspace-edit": stowAdapter }, {
        conversationID: "conv-ws-binary", reservationID: "op-ws-binary", sessionID: "ses-ws-binary",
        date: TURN_DATE, now: TURN_NOW, costUSD: 0.1, budgetUSD: 1,
        workspaceEdit: {
          expectedRevision: seed.created.revisionID, revisionID: candidateRevisionID,
          edits: [{ path: "bin.dat", data: binary, executable: true }],
        },
      })
      expect(receipt.settled).toBe(true)
      const effect = await authority.getEffect("workspace-edit", "op-ws-binary")
      expect(effect.state).toBe("committed")
      expect(effect.request.edits).toEqual([{
        path: "bin.dat", data: { encoding: "base64", data: Buffer.from(binary).toString("base64") },
        executable: true,
      }])
      const observation = await stowAdapter.readback(effect)
      expect(observation.status).toBe("committed")
      expect(observation.requestDigest).toBe(effect.requestDigest)
      const revision = await readWorkspaceRevision(createFileWorkspaceApi(workspaceRoot), candidateRevisionID)
      const bin = revision.files.find(file => file.path === "bin.dat")
      expect([...(bin?.data ?? [])]).toEqual([...binary])
      expect(bin?.executable).toBe(true)
    } finally {
      await authority.close()
    }
  }
})

test("direct beginOperation workspace edits normalize empty, binary and Buffer data for readback", async () => {
  const root = await newRoot("fencing-workspace-direct-binary-")
  const stateDir = await privateDir(root, "state")
  const workspaceRoot = await privateDir(root, "workspace")
  const scope = "synthetic-scope-workspace-direct-binary"
  await provisionFencedAuthority(stateDir)
  const seed = await seedWorkspace(workspaceRoot)
  const authority = await openFencedAuthority(stateDir, { scope })
  try {
    const fence = await firstOwner(authority, "direct-binary-owner")
    const stowAdapter = createStowAdapter(authority, createFileWorkspaceApi(workspaceRoot))

    const emptyRevisionID = "55555555-5555-4555-8555-555555555555"
    const emptyOperationID = "op-direct-empty"
    await beginOperation(authority, fence, {
      conversationID: "conv-direct-empty", reservationID: emptyOperationID, costUSD: 0.1, budgetUSD: 1,
      effects: [{
        kind: "workspace-edit", operationID: emptyOperationID,
        request: {
          expectedRevision: seed.created.revisionID, revisionID: emptyRevisionID,
          edits: [{ path: "empty.bin", data: new Uint8Array(0) }],
        },
        lookup: { parentRevision: seed.created.revisionID, revisionID: emptyRevisionID },
      }],
      sessionID: "ses-direct-empty", now: TURN_NOW,
    })
    await authority.markDispatched(fence, { kind: "workspace-edit", operationID: emptyOperationID }, { now: TURN_NOW })
    const emptyRecord = await authority.getEffect("workspace-edit", emptyOperationID)
    expect(emptyRecord.request.edits).toEqual([
      { path: "empty.bin", data: { encoding: "base64", data: "" } },
    ])
    const emptyDispatch = await stowAdapter.dispatch(fence, emptyRecord, {
      expectedRevision: seed.created.revisionID, revisionID: emptyRevisionID,
      edits: [{ path: "empty.bin", data: new Uint8Array(0) }],
    })
    expect(emptyDispatch.result.status).toBe("committed")
    const emptyReadback = await stowAdapter.readback(emptyRecord)
    expect(emptyReadback.status).toBe("committed")
    expect(emptyReadback.requestDigest).toBe(emptyRecord.requestDigest)
    const emptyReconcile = await reconcileOperation(authority, fence, { "workspace-edit": stowAdapter }, {
      operationID: emptyOperationID, conversationID: "conv-direct-empty", now: TURN_NOW,
    })
    expect(emptyReconcile.receipt?.settled).toBe(true)
    expect(emptyReconcile.effects[0]).toMatchObject({ kind: "workspace-edit", state: "committed" })
    const emptyRevision = await readWorkspaceRevision(createFileWorkspaceApi(workspaceRoot), emptyRevisionID)
    expect(emptyRevision.files.find(file => file.path === "empty.bin")?.data.byteLength).toBe(0)

    const bufferRevisionID = "66666666-6666-4666-8666-666666666666"
    const bufferOperationID = "op-direct-buffer"
    const bufferData = Buffer.from([1, 2, 3, 255])
    await beginOperation(authority, fence, {
      conversationID: "conv-direct-buffer", reservationID: bufferOperationID, costUSD: 0.1, budgetUSD: 1,
      effects: [{
        kind: "workspace-edit", operationID: bufferOperationID,
        request: {
          expectedRevision: emptyRevisionID, revisionID: bufferRevisionID,
          edits: [{ path: "buffer.bin", data: bufferData }],
        },
        lookup: { parentRevision: emptyRevisionID, revisionID: bufferRevisionID },
      }],
      sessionID: "ses-direct-buffer", now: TURN_NOW,
    })
    await authority.markDispatched(fence, { kind: "workspace-edit", operationID: bufferOperationID }, { now: TURN_NOW })
    const bufferRecord = await authority.getEffect("workspace-edit", bufferOperationID)
    expect(bufferRecord.request.edits).toEqual([
      { path: "buffer.bin", data: { encoding: "base64", data: bufferData.toString("base64") } },
    ])
    const bufferDispatch = await stowAdapter.dispatch(fence, bufferRecord, {
      expectedRevision: emptyRevisionID, revisionID: bufferRevisionID,
      edits: [{ path: "buffer.bin", data: bufferData }],
    })
    expect(bufferDispatch.result.status).toBe("committed")
    const bufferReadback = await stowAdapter.readback(bufferRecord)
    expect(bufferReadback.status).toBe("committed")
    expect(bufferReadback.requestDigest).toBe(bufferRecord.requestDigest)
    const bufferReconcile = await reconcileOperation(authority, fence, { "workspace-edit": stowAdapter }, {
      operationID: bufferOperationID, conversationID: "conv-direct-buffer", now: TURN_NOW,
    })
    expect(bufferReconcile.receipt?.settled).toBe(true)
    const bufferRevision = await readWorkspaceRevision(createFileWorkspaceApi(workspaceRoot), bufferRevisionID)
    expect([...(bufferRevision.files.find(file => file.path === "buffer.bin")?.data ?? [])]).toEqual([...bufferData])
  } finally {
    await authority.close()
  }
})
