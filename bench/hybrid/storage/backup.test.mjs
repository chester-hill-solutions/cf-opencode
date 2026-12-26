import assert from "node:assert/strict"
import test from "node:test"
import { coldRestoreWorkspace, restoreFrozenWorkspace } from "./cold-restore.mjs"
import { workspacePhase } from "./workspace-api.mjs"
import {
  exportWorkspaceObjects, readWorkspaceCheckpoint, restoreObjects, restoreWorkspaceObjects,
  restoreWorkspaceObjectsResuming, verifyWorkspaceSnapshot,
} from "./backup.mjs"
import {
  applyWorkspaceEdits, createWorkspace, digest, jsonBytes, readWorkspaceHead, readWorkspaceRevision,
  readWorkspaceWriters, reserveNativeWorkspaceWriter,
} from "./workspace.mjs"

const workspaceID = crypto.randomUUID()
const HEAD = "workspace/head"
const decoder = new TextDecoder()

async function snapshotDigest(forWorkspaceID, revisionID, snapshot) {
  const entries = snapshot.objects.map(({ key, data, contentType, metadata }) => [
    key, data, contentType ?? null, Object.keys(metadata ?? {}).sort().map(name => [name, metadata[name]]),
  ])
  entries.sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0)
  return digest(jsonBytes(["aboiteau-logical-object-set", 1, forWorkspaceID, revisionID, entries]))
}

function memoryApi() {
  const objects = new Map()
  let etagID = 0
  let writes = 0
  return {
    objects,
    async create() {
      if (objects.size) throw new Error("destination is not empty")
    },
    async put(key, data, options = {}) {
      writes++
      const existing = objects.get(key)
      if (options.ifNoneMatch === "*" && existing) throw new Error("precondition failed")
      if (options.ifMatch !== undefined && existing?.etag !== options.ifMatch) throw new Error("precondition failed")
      const row = { data: new Uint8Array(data), etag: `e${++etagID}`, contentType: options.contentType, metadata: options.metadata ?? {} }
      objects.set(key, row)
      return { etag: row.etag }
    },
    async get(key) {
      const row = objects.get(key)
      if (!row) throw Object.assign(new Error(`not found: ${key}`), { status: 404 })
      return { data: new Uint8Array(row.data), etag: row.etag, contentType: row.contentType, metadata: row.metadata }
    },
    async list(cursor) {
      const keys = [...objects.keys()].sort()
      const offset = cursor === undefined ? 0 : Number(cursor)
      const page = keys.slice(offset, offset + 3)
      const next = offset + page.length
      return { keys: page, ...(next < keys.length ? { truncated: true, next: String(next) } : { truncated: false }) }
    },
    writeCount: () => writes,
  }
}

async function fixture() {
  const source = memoryApi()
  const base = await createWorkspace(source, [
    { path: "README.md", data: "before\n" },
    { path: "bin/tool", data: Uint8Array.from([0, 255, 1]), executable: true },
  ])
  const selected = await applyWorkspaceEdits(source, base.revisionID, [{ path: "README.md", data: "selected\n" }])
  assert.equal(selected.status, "committed")
  return { source, base, selected }
}

test("exports a named immutable ancestry while an editor advances live head and restores exactly", async () => {
  const { source, base, selected } = await fixture()
  const checkpoint = await readWorkspaceCheckpoint(source, workspaceID)
  const originalGet = source.get.bind(source)
  const beforeExport = source.writeCount()
  let editorStarted = false
  let advance
  source.get = async key => {
    const value = await originalGet(key)
    if (!editorStarted && key === `workspace/revisions/${selected.revisionID}`) {
      editorStarted = true
      advance = await applyWorkspaceEdits(source, selected.revisionID, [{ path: "during-backup.txt", data: "live\n" }])
    }
    return value
  }
  const snapshot = await exportWorkspaceObjects(source, selected.revisionID, workspaceID)
  assert.equal(advance.status, "committed")
  assert.equal((await readWorkspaceHead(source)).revisionID, advance.revisionID)
  assert.equal(source.writeCount() - beforeExport, 3, "export must not write; only editor blob, manifest and head should be added")
  const backupHead = snapshot.objects.find(value => value.key === HEAD)
  assert.equal(JSON.parse(decoder.decode(Uint8Array.from(atob(backupHead.data), char => char.charCodeAt(0)))).revisionID, selected.revisionID)
  assert.equal(snapshot.objects.some(value => value.key === `workspace/revisions/${advance.revisionID}`), false)

  const destination = memoryApi()
  await restoreWorkspaceObjects(destination, snapshot, checkpoint)
  assert.deepEqual(await exportWorkspaceObjects(destination, selected.revisionID, workspaceID), snapshot)
  assert.deepEqual(await readWorkspaceHead(destination), { revisionID: selected.revisionID })
  const restored = await readWorkspaceRevision(destination, selected.revisionID)
  assert.equal(restored.parentRevision, base.revisionID)
  assert.equal(decoder.decode(restored.files.find(file => file.path === "README.md").data), "selected\n")
  assert.equal(restored.files.some(file => file.path === "during-backup.txt"), false)
})

test("backup exports only committed named content while a writer and candidate remain unresolved", async () => {
  const source = memoryApi()
  const base = await createWorkspace(source, [{ path: "README.md", data: "base\n" }])
  const native = await reserveNativeWorkspaceWriter(source, {
    jobID: crypto.randomUUID(), expectedRevision: base.revisionID,
    candidateRevisionID: crypto.randomUUID(), intentSHA256: "a".repeat(64),
  })
  assert.equal(native.status, "owner")
  const queued = await applyWorkspaceEdits(source, base.revisionID, [{ path: "queued.txt", data: "candidate" }])
  assert.equal(queued.status, "queued")
  await assert.rejects(exportWorkspaceObjects(source, queued.candidateRevision), /not reachable from the live committed head/)

  const checkpoint = await readWorkspaceCheckpoint(source, workspaceID)
  const snapshot = await exportWorkspaceObjects(source, base.revisionID, workspaceID)
  const headRecord = JSON.parse(decoder.decode(Uint8Array.from(atob(snapshot.objects.find(value => value.key === HEAD).data), char => char.charCodeAt(0))))
  assert.deepEqual(Object.keys(headRecord).sort(), ["revisionID", "schemaVersion"], "backup captures committed content, not live writer authority")
  const destination = memoryApi()
  await restoreWorkspaceObjects(destination, snapshot, checkpoint)
  const restoredWriters = await readWorkspaceWriters(destination)
  assert.equal(restoredWriters.owner, null)
  assert.deepEqual(restoredWriters.queue, [])
  assert.deepEqual(await readWorkspaceHead(destination), { revisionID: base.revisionID })
})

test("interrupted or corrupt restore leaves the staged destination without a published head", async () => {
  const { source, selected } = await fixture()
  const checkpoint = await readWorkspaceCheckpoint(source, workspaceID)
  const snapshot = await exportWorkspaceObjects(source, selected.revisionID, workspaceID)

  const interruptedDestination = memoryApi()
  let puts = 0
  const interrupted = {
    ...interruptedDestination,
    put: async (...args) => {
      if (++puts === 2) throw new Error("interrupted before head")
      return interruptedDestination.put(...args)
    },
  }
  await assert.rejects(restoreWorkspaceObjects(interrupted, snapshot, checkpoint), /interrupted before head/)
  assert.equal(interruptedDestination.objects.has(HEAD), false)

  const corrupt = structuredClone(snapshot)
  const blob = corrupt.objects.find(value => value.key.startsWith("workspace/blobs/"))
  blob.data = `${blob.data.slice(0, -4)}AAAA`
  const corruptDestination = memoryApi()
  await assert.rejects(restoreWorkspaceObjects(corruptDestination, corrupt, checkpoint))
  assert.equal(corruptDestination.writeCount(), 0)
  assert.equal(corruptDestination.objects.has(HEAD), false)
})

test("only the independently retained checkpoint may publish a workspace head", async () => {
  const { source, base, selected } = await fixture()
  const before = source.writeCount()
  const checkpoint = await readWorkspaceCheckpoint(source, workspaceID)
  const stale = await exportWorkspaceObjects(source, base.revisionID, workspaceID)
  const current = await exportWorkspaceObjects(source, selected.revisionID, workspaceID)
  const destination = memoryApi()
  let creates = 0
  const create = destination.create
  destination.create = async () => { creates++; await create() }

  await assert.rejects(workspacePhase(destination, "workspace-restore", { snapshot: stale, checkpoint }), /differs from expected checkpoint/)
  await assert.rejects(workspacePhase(destination, "workspace-restore", { snapshot: current }), /checkpoint is required/)
  const historical = await exportWorkspaceObjects(source, base.revisionID)
  await assert.rejects(restoreWorkspaceObjects(destination, historical, checkpoint), /workspace identity/)
  await assert.rejects(restoreObjects(destination, historical), /checkpoint-verified restore/)
  assert.equal(creates, 0)
  assert.equal(destination.writeCount(), 0)
  assert.equal(destination.objects.has(HEAD), false)

  await workspacePhase(destination, "workspace-restore", { snapshot: current, checkpoint })
  assert.deepEqual(await readWorkspaceHead(destination), { revisionID: selected.revisionID })
  assert.deepEqual(await exportWorkspaceObjects(destination, selected.revisionID, workspaceID), current)
  assert.deepEqual(await exportWorkspaceObjects(source, base.revisionID, workspaceID), stale)
  assert.equal(source.writeCount(), before)
})

test("same revision UUID cannot substitute another workspace or different committed bytes", async () => {
  const source = memoryApi()
  const { revisionID } = await createWorkspace(source, [{ path: "a", data: "original" }])
  const checkpoint = await readWorkspaceCheckpoint(source, workspaceID)
  const current = await exportWorkspaceObjects(source, revisionID, workspaceID)
  const other = memoryApi()
  await createWorkspace(other, [{ path: "a", data: "replaced" }], revisionID)
  const foreign = await exportWorkspaceObjects(other, revisionID, crypto.randomUUID())
  const destination = memoryApi()
  destination.create = async () => assert.fail("refusal must precede destination creation")

  await assert.rejects(restoreWorkspaceObjects(destination, foreign, checkpoint), /workspace identity/)
  await assert.rejects(restoreWorkspaceObjects(destination, { ...current, workspaceID: foreign.workspaceID }, checkpoint), /workspace identity/)
  await assert.rejects(restoreWorkspaceObjects(destination, { ...foreign, workspaceID }, checkpoint), /workspace digest/)
  await assert.rejects(restoreWorkspaceObjects(destination, current, revisionID), /checkpoint is required/)
  await assert.rejects(restoreWorkspaceObjects(destination, current, { ...checkpoint, sha256: "" }), /checkpoint is required/)
  assert.equal(destination.writeCount(), 0)
  assert.equal(destination.objects.has(HEAD), false)

  const good = memoryApi()
  await restoreWorkspaceObjects(good, { ...current, objects: [...current.objects].reverse() }, checkpoint)
  assert.deepEqual(await exportWorkspaceObjects(good, revisionID, workspaceID), current)
})

test("frozen restore needs a current independent pin even when archive and supplied pin agree", async () => {
  const source = memoryApi()
  const cut = { tenantID: crypto.randomUUID(), workspaceID, generation: 2, deletionBound: 4, receiptBound: 7 }
  async function capture() {
    const checkpoint = await readWorkspaceCheckpoint(source, workspaceID)
    const snapshot = await exportWorkspaceObjects(source, checkpoint.revisionID, workspaceID)
    return { cut: { ...cut }, checkpoint, snapshot }
  }
  const a = await createWorkspace(source, [{ path: "file", data: "A" }])
  const old = await capture()
  const b = await applyWorkspaceEdits(source, a.revisionID, [{ path: "file", data: "B" }])
  assert.equal(b.status, "committed")
  const held = {
    authenticated: true, cut: { ...cut }, writerStoppedGeneration: cut.generation,
    checkpoint: await readWorkspaceCheckpoint(source, workspaceID),
  }
  const latest = await capture()
  const destination = memoryApi()
  let creates = 0
  const create = destination.create
  destination.create = async () => { creates++; await create() }
  const restore = (name, payload) => workspacePhase(destination, name, payload)
  const inspect = async (...args) => {
    assert.deepEqual(await restoreFrozenWorkspace(restore, ...args), { status: "inspection_only" })
  }

  // Give A even the current cut labels. Its own valid pin must not authorize it.
  await inspect(old, held, cut)
  await inspect({ ...latest, ...held }, undefined, cut)
  await inspect(latest, { ...held, checkpoint: undefined }, cut)
  for (const field of ["deletionBound", "receiptBound"]) {
    const incomplete = { ...cut, [field]: undefined }
    await inspect({ ...latest, cut: incomplete }, { ...held, cut: incomplete }, incomplete)
  }
  await inspect(latest, held, undefined)
  await inspect(latest, { ...held, authenticated: false }, cut)
  for (const writerStoppedGeneration of [undefined, 1]) {
    await inspect(latest, { ...held, writerStoppedGeneration }, cut)
  }
  for (const change of [
    { tenantID: crypto.randomUUID() }, { workspaceID: crypto.randomUUID() },
    { generation: 1 }, { deletionBound: 3 }, { receiptBound: 6 },
  ]) {
    const stale = { ...cut, ...change }
    await inspect({ ...latest, cut: stale }, held, cut)
    await inspect(latest, { ...held, cut: stale }, cut)
    await inspect({ ...latest, cut: stale }, { ...held, cut: stale }, cut)
  }
  await inspect({ ...latest, checkpoint: { ...latest.checkpoint, sha256: "0".repeat(64) } }, held, cut)
  await assert.rejects(restoreFrozenWorkspace(restore, { ...latest, snapshot: old.snapshot }, held, cut), /head differs/)
  const changed = structuredClone(latest)
  changed.snapshot.objects.find(object => object.key === HEAD).metadata = { altered: "true" }
  await assert.rejects(restoreFrozenWorkspace(restore, changed, held, cut), /digest differs/)
  assert.equal(creates, 0)
  assert.equal(destination.writeCount(), 0)

  await restoreFrozenWorkspace(restore, latest, held, cut)
  assert.equal(creates, 1)
  assert.deepEqual(await exportWorkspaceObjects(destination, b.revisionID, workspaceID), latest.snapshot)
})

test("incomplete workspace ancestry refuses dry run and rerun before any destination access", async () => {
  const { source, base, selected } = await fixture()
  const original = await exportWorkspaceObjects(source, selected.revisionID, workspaceID)
  const checkpoint = await readWorkspaceCheckpoint(source, workspaceID)
  const incomplete = structuredClone(original)
  incomplete.objects = incomplete.objects.filter(object => object.key !== `workspace/revisions/${base.revisionID}`)
  assert.equal(incomplete.objects.length, original.objects.length - 1)
  // A consistent outer inventory does not prove that every referenced part exists.
  const cut = { ...checkpoint, sha256: await snapshotDigest(workspaceID, selected.revisionID, incomplete) }
  const before = structuredClone(incomplete)
  const writes = source.writeCount()
  const untouched = new Proxy({}, { get() { assert.fail("unexpected destination access") } })
  for (const verify of [
    () => verifyWorkspaceSnapshot(incomplete, cut),
    () => restoreWorkspaceObjects(untouched, incomplete, cut),
    () => restoreWorkspaceObjectsResuming(untouched, incomplete, cut),
  ]) await assert.rejects(verify(), /missing workspace snapshot part/)
  assert.deepEqual(incomplete, before)
  assert.equal(source.writeCount(), writes)
  assert.deepEqual(await exportWorkspaceObjects(source, selected.revisionID, workspaceID), original)
})

test("verifyWorkspaceSnapshot checks bytes, checkpoint and selected ancestry", async () => {
  const { source, selected } = await fixture()
  const checkpoint = await readWorkspaceCheckpoint(source, workspaceID)
  const snapshot = await exportWorkspaceObjects(source, selected.revisionID, workspaceID)
  const verified = await verifyWorkspaceSnapshot(snapshot, checkpoint)
  assert.equal(verified.restoredObjects, snapshot.objects.length)
  assert.ok(verified.restoredBytes > 0)
  const corrupt = structuredClone(snapshot)
  const blob = corrupt.objects.find(object => object.key.startsWith("workspace/blobs/"))
  blob.data = `${blob.data.slice(0, -4)}AAAA`
  await assert.rejects(verifyWorkspaceSnapshot(corrupt, checkpoint), /workspace digest differs/)
  await assert.rejects(verifyWorkspaceSnapshot(snapshot, { ...checkpoint, sha256: "0".repeat(64) }), /workspace digest differs/)

  const forged = structuredClone(snapshot)
  const revisionObject = forged.objects.find(object => object.key === `workspace/revisions/${selected.revisionID}`)
  const revision = JSON.parse(Buffer.from(revisionObject.data, "base64").toString("utf8"))
  revision.parentRevision = null
  revisionObject.data = Buffer.from(JSON.stringify(revision)).toString("base64")
  const forgedCheckpoint = { ...checkpoint, sha256: await snapshotDigest(workspaceID, checkpoint.revisionID, forged) }
  await assert.rejects(verifyWorkspaceSnapshot(forged, forgedCheckpoint), /workspace ancestry key set differs/)
  const destination = memoryApi()
  await assert.rejects(restoreWorkspaceObjectsResuming(destination, forged, forgedCheckpoint), /workspace ancestry key set differs/)
  assert.equal(destination.objects.has(HEAD), false, "ancestry refusal must precede head publication")
})

test("resume refuses unexpected destination keys and altered previously staged bytes", async () => {
  const { source, selected } = await fixture()
  const checkpoint = await readWorkspaceCheckpoint(source, workspaceID)
  const snapshot = await exportWorkspaceObjects(source, selected.revisionID, workspaceID)

  const extra = memoryApi()
  await extra.create()
  await extra.put("unexpected/extra", new TextEncoder().encode("extra"), { contentType: "text/plain", metadata: {} })
  const extraWrites = extra.writeCount()
  await assert.rejects(restoreWorkspaceObjectsResuming(extra, snapshot, checkpoint), /unexpected key/)
  assert.equal(extra.writeCount(), extraWrites)
  assert.equal(extra.objects.has(HEAD), false)

  const staged = memoryApi()
  let puts = 0
  const interrupted = {
    ...staged,
    put: async (...args) => {
      if (++puts === 2) throw new Error("interrupted before head")
      return staged.put(...args)
    },
  }
  await assert.rejects(restoreWorkspaceObjects(interrupted, snapshot, checkpoint), /interrupted before head/)
  assert.equal(staged.objects.has(HEAD), false)
  const stagedKey = [...staged.objects.keys()][0]
  staged.objects.get(stagedKey).data[0] ^= 0xff
  const stagedWrites = staged.writeCount()
  await assert.rejects(restoreWorkspaceObjectsResuming(staged, snapshot, checkpoint), /verification failed/)
  assert.equal(staged.writeCount(), stagedWrites)
  assert.equal(staged.objects.has(HEAD), false)
})

test("resume refuses an already-published head with missing content and never repairs it in place", async () => {
  const { source, selected } = await fixture()
  const checkpoint = await readWorkspaceCheckpoint(source, workspaceID)
  const snapshot = await exportWorkspaceObjects(source, selected.revisionID, workspaceID)
  const destination = memoryApi()
  await destination.create()
  const head = snapshot.objects.find(object => object.key === HEAD)
  await destination.put(head.key, Uint8Array.from(atob(head.data), character => character.charCodeAt(0)), {
    contentType: head.contentType, metadata: head.metadata,
  })
  const writes = destination.writeCount()
  await assert.rejects(restoreWorkspaceObjectsResuming(destination, snapshot, checkpoint), /destination key set differs from snapshot/)
  assert.equal(destination.writeCount(), writes)
  assert.equal(destination.objects.has(HEAD), true)
})

test("cold rehearsal restores the frozen concurrent edit through authenticated transport", async () => {
  function host() {
    const api = memoryApi()
    return (name, payload) => workspacePhase(api, name, payload)
  }
  const result = await coldRestoreWorkspace(host(), host(), host())
  assert.equal(result.restoredRevision, result.advancedHead)
  assert.equal(result.exactObjectSetRestored, true)
})
