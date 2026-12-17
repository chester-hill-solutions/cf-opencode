import assert from "node:assert/strict"
import { isDeepStrictEqual } from "node:util"
import { WRITER_UUID } from "./workspace.mjs"
import { createHash } from "node:crypto"
import { encryptBytes, decryptBytes } from "../../../src/archive-crypto.ts"

// Transport the fixture through the same authenticated archive framing as the
// product. Only the local runner holds the disposable key. Sources are quiescent.
export async function coldRestore(source, destination) {
  const snapshot = await source("export")
  const base = snapshot.objects.find(object => object.key === "base")
  assert.equal(base?.contentType, "application/octet-stream")
  assert.deepEqual(base.metadata, { purpose: "base-fixture" })
  const bytes = new TextEncoder().encode(JSON.stringify(snapshot))
  const key = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"])
  const archive = await encryptBytes(bytes, key)
  const damaged = archive.slice()
  damaged[damaged.length - 1] ^= 1
  await assert.rejects(decryptBytes(damaged, key), /authentication/)
  const recovered = JSON.parse(new TextDecoder().decode(await decryptBytes(archive, key)))
  const restored = await destination("restore", recovered)
  assert.deepEqual(await destination("export"), snapshot)
  const reference = await source("reconcile")
  assert.equal(reference.status, "resolved")
  assert.deepEqual(await destination("reconcile"), reference)
  return {
    restored,
    plaintextSHA256: createHash("sha256").update(bytes).digest("hex"),
    archiveBytes: archive.length,
    tamperRejected: true,
    originalWinner: reference.winner,
    head: reference.head,
  }
}

// Synthetic only: held comes from the second operator, current from the rehearsal
// coordinator. Neither is decoded from the archive. Equal cuts are required:
// a later generation or unrecognized bound is not permission to roll forward.
export async function restoreFrozenWorkspace(destination, archive, held, current, interrupted = false) {
  const generation = current?.generation
  const checkpoint = held?.checkpoint
  if (held?.authenticated !== true || !Number.isSafeInteger(generation) || generation < 1 ||
    held.writerStoppedGeneration !== generation ||
    typeof current.tenantID !== "string" || !WRITER_UUID.test(current.tenantID) ||
    typeof current.workspaceID !== "string" || !WRITER_UUID.test(current.workspaceID) ||
    checkpoint?.workspaceID !== current.workspaceID ||
    !Number.isSafeInteger(current.deletionBound) || current.deletionBound < 0 ||
    !Number.isSafeInteger(current.receiptBound) || current.receiptBound < 0 ||
    !isDeepStrictEqual(held.cut, current) || !isDeepStrictEqual(archive?.cut, current) ||
    !isDeepStrictEqual(archive.checkpoint, checkpoint)) {
    return { status: "inspection_only" }
  }
  // Only the held pin can authorize bytes. Both paths use restoreWorkspaceObjects.
  return destination(interrupted ? "workspace-restore-interrupted" : "workspace-restore", {
    snapshot: archive.snapshot, checkpoint,
  })
}

/** Archive a named workspace revision while its live head advances, then verify cross-host restore. */
export async function coldRestoreWorkspace(source, destination, interruptedDestination) {
  const advanced = await source("workspace-backup-advance")
  // This synthetic runner owns the namespace; bare Stow has no tenant identity.
  const workspaceID = crypto.randomUUID()
  // The concurrent editor has returned. Mock independent custody and stop
  // evidence for this cut; Stow supplies neither fencing nor these bounds.
  const current = { tenantID: crypto.randomUUID(), workspaceID, generation: 2, deletionBound: 1, receiptBound: 3 }
  const held = {
    authenticated: true, cut: { ...current }, writerStoppedGeneration: current.generation,
    checkpoint: await source("workspace-checkpoint", { workspaceID }),
  }
  const checkpoint = await source("workspace-checkpoint", { workspaceID })
  assert.equal(checkpoint.workspaceID, workspaceID)
  const expectedRevisionID = checkpoint.revisionID
  assert.equal(expectedRevisionID, advanced.advancedHead)
  const snapshot = await source("workspace-export", { workspaceID, revisionID: expectedRevisionID })
  assert.notEqual(advanced.selectedRevision, advanced.advancedHead)
  assert.equal(advanced.sourceWritesDuringBackup, 3, "source writes should belong only to the concurrent editor")
  const headObject = advanced.snapshot.objects.find(object => object.key === "workspace/head")
  assert.ok(headObject)
  assert.equal(JSON.parse(new TextDecoder().decode(decodeBase64(headObject.data))).revisionID, advanced.selectedRevision)

  const bytes = new TextEncoder().encode(JSON.stringify({ cut: current, checkpoint, snapshot }))
  const key = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"])
  const archive = await encryptBytes(bytes, key)
  const damaged = archive.slice()
  damaged[damaged.length - 1] ^= 1
  let corruptDestinationCalls = 0
  await assert.rejects(async () => {
    const plaintext = await decryptBytes(damaged, key)
    corruptDestinationCalls++
    await restoreFrozenWorkspace(destination, JSON.parse(new TextDecoder().decode(plaintext)), held, current)
  }, /authentication/)
  assert.equal(corruptDestinationCalls, 0, "corrupt authenticated backup reached the restore adapter")

  const recovered = JSON.parse(new TextDecoder().decode(await decryptBytes(archive, key)))
  const interrupted = await restoreFrozenWorkspace(interruptedDestination, recovered, held, current, true)
  assert.equal(interrupted.status, "interrupted")
  assert.equal(interrupted.attemptedPuts, 2)
  assert.equal(interrupted.headPublished, false, "interrupted restore exposed a head before verification")

  const restored = await restoreFrozenWorkspace(destination, recovered, held, current)
  const roundTrip = await destination("workspace-export", { workspaceID, revisionID: expectedRevisionID })
  assert.deepEqual(roundTrip, snapshot, "restored object set differs from the named immutable revision")
  const head = await destination("workspace-head", {})
  assert.deepEqual(head, { revisionID: expectedRevisionID })
  const revision = await destination("workspace-read", { revisionID: expectedRevisionID })
  assert.notEqual(revision.parentRevision, null, "backup omitted the reachable parent revision")
  assert.ok(revision.files.some(file => file.path === "README.md" && new TextDecoder().decode(Uint8Array.from(file.data)) === "selected\n"))
  assert.ok(revision.files.some(file => file.path === "during-backup.txt"), "latest committed edit missing")
  return {
    selectedRevision: advanced.selectedRevision,
    restoredRevision: expectedRevisionID,
    advancedHead: advanced.advancedHead,
    sourceWritesDuringBackup: advanced.sourceWritesDuringBackup,
    restored,
    archiveBytes: archive.length,
    plaintextSHA256: createHash("sha256").update(bytes).digest("hex"),
    tamperRejectedBeforeRestore: true,
    interruptedRestoreKeptHeadPrivate: true,
    parentRevisionRestored: revision.parentRevision,
    exactObjectSetRestored: true,
  }
}

function decodeBase64(value) {
  const binary = atob(value)
  return Uint8Array.from(binary, character => character.charCodeAt(0))
}
