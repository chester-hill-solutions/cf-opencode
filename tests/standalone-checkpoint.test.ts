import { expect, test } from "bun:test"
import { join } from "node:path"
import { decryptBytes } from "../src/archive-crypto"
import { openStandaloneWorkspaceOwnership } from "../scripts/standalone-workspace-ownership"
import { readWorkspaceCheckpoint, restoreWorkspaceObjects } from "../bench/hybrid/storage/backup.mjs"
import { applyWorkspaceEdits, readWorkspaceFile } from "../runtime/stow/workspace.mjs"
import { CHECKPOINT_RECEIPT_KEY, writeStandaloneCheckpoint } from "../scripts/standalone-checkpoint"
import { fixture, workspaceObjects, file, idle, turn } from "./fixtures/standalone-checkpoint"

test("standalone checkpoint preserves the verified workspace across interruption and SQLite reopen", () =>
  fixture(async (input, reopen, root) => {
    const receipt = await writeStandaloneCheckpoint(input)
    const { source, archive, checkpoint, handle } = input
    expect(receipt.checkpoint).toEqual(checkpoint)
    const revision = crypto.randomUUID()
    await applyWorkspaceEdits(source, checkpoint.revisionID, [{ path: file.path, data: "changed" }], revision)
    const next = { ...input, checkpoint: await readWorkspaceCheckpoint(source, checkpoint.workspaceID) }
    expect(next.checkpoint.revisionID).toBe(revision)
    await expect(writeStandaloneCheckpoint(input)).rejects.toThrow("head changed")
    await expect(writeStandaloneCheckpoint({ ...next, archive: { ...archive, async put(...args) {
      await archive.put(...args)
      throw new Error("lost archive acknowledgement")
    } } })).rejects.toThrow("lost archive acknowledgement")
    await expect(writeStandaloneCheckpoint({ ...next, archive: { ...archive, async get(name) {
      const object = await archive.get(name)
      if (!object) throw new Error("missing archive")
      const bytes = new Uint8Array(await new Response(object.body).arrayBuffer())
      bytes[0] = 0
      return { ...object, body: new Blob([bytes]).stream() }
    } } })).rejects.toThrow("bytes differ")
    let active = true
    await expect(writeStandaloneCheckpoint({ ...next, current: () => active, archive: { ...archive, async get(name) {
      const stored = await archive.get(name)
      active = false
      return stored
    } } })).rejects.toThrow()
    expect(active).toBe(false)
    expect(await handle.storage.get(CHECKPOINT_RECEIPT_KEY)).toEqual(receipt)

    const fresh = await reopen()
    expect(await fresh.handle.storage.get(CHECKPOINT_RECEIPT_KEY)).toEqual(receipt)
    const stored = await fresh.archive.get(receipt.key)
    if (!stored) throw new Error("missing prior archive")
    expect(stored.version).toBe(receipt.version)
    const ciphertext = new Uint8Array(await new Response(stored.body).arrayBuffer())
    expect(ciphertext.length).toBe(receipt.size)
    const snapshot = JSON.parse(new TextDecoder().decode(await decryptBytes(ciphertext, fresh.key)))
    const restored = workspaceObjects(join(root, "restore.sqlite"))
    try {
      await restoreWorkspaceObjects(restored, snapshot, checkpoint)
      expect(await readWorkspaceCheckpoint(restored, checkpoint.workspaceID)).toEqual(checkpoint)
      expect(await readWorkspaceFile(restored, checkpoint.revisionID, file.path)).toMatchObject(file)
    } finally { restored.close() }
    const owner = await openStandaloneWorkspaceOwnership(fresh.handle)
    await owner.bindTurn(turn)
    await expect(writeStandaloneCheckpoint({ ...fresh, checkpoint: next.checkpoint, fence: input.fence })).rejects.toThrow()
    expect(await fresh.handle.storage.get(CHECKPOINT_RECEIPT_KEY)).toEqual(receipt)
    const saved = await writeStandaloneCheckpoint({ ...fresh, checkpoint: next.checkpoint })
    expect(saved.checkpoint.revisionID).toBe(revision)
    expect(saved.key).not.toBe(receipt.key)
  }))

test("standalone checkpoint refuses stale binding, active work and unverified sources before upload", () =>
  fixture(async input => {
    let writes = 0
    const capture = { ...input, archive: { ...input.archive, async put() { writes++ } } }
    const { handle, fence } = input
    await expect(writeStandaloneCheckpoint({ ...capture, fence: { ...fence, ownerNonce: "retired" } })).rejects.toThrow()
    await expect(writeStandaloneCheckpoint({ ...capture, turn: { ...turn, operationID: "different" } })).rejects.toThrow()
    await expect(writeStandaloneCheckpoint({ ...capture, checkpoint: { ...input.checkpoint, sha256: "0".repeat(64) } })).rejects.toThrow()
    for (const busy of [{ phase: "running" }, { turnID: "active" }, { budgetReservation: { dispatched: true } }]) {
      await handle.storage.put("state", { ...idle, ...busy })
      await expect(writeStandaloneCheckpoint(capture)).rejects.toThrow("not idle")
    }
    await handle.storage.put("state", idle)
    const owner = await openStandaloneWorkspaceOwnership(handle)
    await owner.ledger.transaction(tx => tx.put("workspace-tool:v1:pending", { result: { status: "unknown" } }))
    await expect(writeStandaloneCheckpoint(capture)).rejects.toThrow("pending work")
    expect(writes).toBe(0)
    expect(await handle.storage.get(CHECKPOINT_RECEIPT_KEY)).toBeUndefined()
  }))
