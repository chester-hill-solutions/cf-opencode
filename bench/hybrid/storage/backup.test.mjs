import assert from "node:assert/strict"
import test from "node:test"
import { workspacePhase } from "./workspace-api.mjs"
import { exportWorkspaceObjects, readWorkspaceCheckpoint, restoreObjects, restoreWorkspaceObjects } from "./backup.mjs"
import {
  applyWorkspaceEdits, createWorkspace, readWorkspaceHead, readWorkspaceRevision, readWorkspaceWriters,
  reserveNativeWorkspaceWriter,
} from "./workspace.mjs"

const workspaceID = crypto.randomUUID()
const HEAD = "workspace/head"
const decoder = new TextDecoder()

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
      if (!row) throw new Error(`not found: ${key}`)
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
