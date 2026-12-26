import assert from "node:assert/strict"
import test from "node:test"
import { randomUUID } from "node:crypto"
import {
  abortNativeWorkspaceWriter,
  createWorkspace,
  inspectNativeWorkspaceWriter,
  publishWorkspaceEditsWithWriter,
  readWorkspaceHead,
  readWorkspaceRevision,
  reserveNativeWorkspaceWriter,
  tryReserveNativeWorkspaceWriter,
} from "./workspace.mjs"
import { decoder, memoryApi } from "./workspace-test-helpers.mjs"

function request(expectedRevision) {
  return { jobID: randomUUID(), expectedRevision, candidateRevisionID: randomUUID(), intentSHA256: "1".repeat(64) }
}

function stopEvidence(owner, identity = "2".repeat(64)) {
  return { verified: true, jobID: owner.jobID, expectedRevision: owner.expectedRevision,
    candidateRevisionID: owner.candidateRevisionID, fence: owner.fence,
    vmStarted: true, qemuStopped: true, cleanupConfirmed: true, identitySHA256: identity }
}

function inspectValue(owner, evidence) {
  return { ...owner, verifiedStopEvidence: evidence }
}

test("native publication refuses metadata, symlink, escape and size policy before changing the head", async () => {
  const api = memoryApi()
  const base = await createWorkspace(api, [
    { path: "README.md", data: "base\n" },
    { path: "old.txt", data: "old\n" },
    { path: "remove.me", data: "remove\n" },
  ])
  assert.equal(base.status, "committed")
  const job = request(base.revisionID)
  const reserved = await reserveNativeWorkspaceWriter(api, job)
  assert.equal(reserved.status, "owner")
  const evidence = stopEvidence(reserved.owner)
  const beforeWrites = api.writeCount(), beforeObjects = api.objects.size

  const refused = [
    { edits: [{ path: "README.md", data: "x", executable: false, mode: 0o755 }], pattern: /unsupported fields/ },
    { edits: [{ path: "link", data: "README.md", symlink: true }], pattern: /unsupported fields/ },
    { edits: [{ path: "rename.txt", oldPath: "old.txt", data: "old\n" }], pattern: /unsupported fields/ },
    { edits: [{ path: "../escape.txt", data: "x" }], pattern: /traversal/ },
    { edits: [{ path: "notes\\escape.txt", data: "x" }], pattern: /bounded relative ASCII path/ },
    { edits: [{ path: ".git/config", data: "x" }], pattern: /reserved for workspace control/ },
    { edits: [{ path: "large.bin", data: new Uint8Array(256 * 1024 + 1) }], pattern: /per-file byte limit/ },
    { edits: Array.from({ length: 5 }, (_, index) => ({ path: `big-${index}`, data: new Uint8Array(256 * 1024) })), pattern: /total byte limit/ },
    { edits: [{ path: "missing.txt", delete: true }], pattern: /cannot delete missing file/ },
    { edits: [{ path: "README.md", data: "x", executable: "yes" }], pattern: /executable must be boolean/ },
  ]
  for (const { edits, pattern } of refused) {
    await assert.rejects(publishWorkspaceEditsWithWriter(api, {
      ...job, fence: reserved.owner.fence, edits, verifiedStopEvidence: evidence,
    }), pattern)
    assert.equal(api.writeCount(), beforeWrites, "policy refusal must write nothing")
    assert.equal(api.objects.size, beforeObjects)
    assert.equal((await readWorkspaceHead(api)).revisionID, base.revisionID)
  }

  const binary = Uint8Array.from([0, 255, 0, 13, 10])
  const committed = await publishWorkspaceEditsWithWriter(api, {
    ...job, fence: reserved.owner.fence, verifiedStopEvidence: evidence,
    edits: [
      { path: "README.md", data: binary, executable: true },
      { path: "old.txt", delete: true },
      { path: "remove.me", delete: true },
      { path: "renamed.txt", data: "old\n", executable: false },
    ],
  })
  assert.deepEqual(committed, { status: "committed", revisionID: job.candidateRevisionID, parentRevision: base.revisionID })
  assert.equal((await readWorkspaceHead(api)).revisionID, job.candidateRevisionID)
  const revision = await readWorkspaceRevision(api, job.candidateRevisionID)
  assert.equal(revision.parentRevision, base.revisionID)
  assert.deepEqual(revision.files.map(file => [file.path, file.mode, [...file.data]]).sort(), [
    ["README.md", 0o755, [...binary]],
    ["renamed.txt", 0o644, [...new TextEncoder().encode("old\n")]],
  ].sort())
  const original = await readWorkspaceRevision(api, base.revisionID)
  assert.equal(decoder.decode(original.files.find(file => file.path === "README.md")?.data), "base\n")
  assert.equal(original.files.some(file => file.path === "renamed.txt"), false)
})

test("two native writers on the same base yield at most one new head and stale reservation conflicts", async () => {
  const api = memoryApi()
  const base = await createWorkspace(api, [{ path: "README.md", data: "base\n" }])
  const first = request(base.revisionID), second = request(base.revisionID)
  const owner = await reserveNativeWorkspaceWriter(api, first)
  assert.equal(owner.status, "owner")
  const beforeBusy = api.writeCount()
  assert.deepEqual(await tryReserveNativeWorkspaceWriter(api, second), { status: "busy" })
  assert.equal(api.writeCount(), beforeBusy)

  const evidence = stopEvidence(owner.owner)
  const published = await publishWorkspaceEditsWithWriter(api, {
    ...first, fence: owner.owner.fence, edits: [{ path: "README.md", data: "winner\n" }], verifiedStopEvidence: evidence,
  })
  assert.equal(published.status, "committed")
  const head = await readWorkspaceHead(api)
  assert.equal(head.revisionID, first.candidateRevisionID)

  const beforeStale = api.writeCount()
  const stale = await tryReserveNativeWorkspaceWriter(api, second)
  assert.deepEqual(stale, { status: "conflict", headRevision: head.revisionID })
  assert.equal(api.writeCount(), beforeStale)
  assert.equal((await readWorkspaceHead(api)).revisionID, first.candidateRevisionID)
  const winner = await readWorkspaceRevision(api, first.candidateRevisionID)
  assert.equal(winner.parentRevision, base.revisionID)
  assert.equal(decoder.decode(winner.files.find(file => file.path === "README.md")?.data), "winner\n")
  assert.equal(api.objects.has(`workspace/revisions/${second.candidateRevisionID}`), false)
})

test("a recorded native publication is recovered by read-only inspection and replay writes nothing", async () => {
  const api = memoryApi()
  const base = await createWorkspace(api, [{ path: "README.md", data: "base\n" }])
  const job = request(base.revisionID)
  const reserved = await reserveNativeWorkspaceWriter(api, job)
  assert.equal(reserved.status, "owner")
  const evidence = stopEvidence(reserved.owner)
  const publish = { ...job, fence: reserved.owner.fence, edits: [{ path: "README.md", data: "committed\n" }], verifiedStopEvidence: evidence }
  const committed = await publishWorkspaceEditsWithWriter(api, publish)
  assert.equal(committed.status, "committed")
  const beforeInspect = api.writeCount()
  assert.deepEqual(await inspectNativeWorkspaceWriter(api, inspectValue(reserved.owner, evidence)), committed)
  assert.equal(api.writeCount(), beforeInspect, "inspection after lost reply is read-only")
  const beforeReplay = api.writeCount()
  assert.deepEqual(await publishWorkspaceEditsWithWriter(api, publish), committed)
  assert.equal(api.writeCount(), beforeReplay, "replayed original receipt does not publish twice")
  assert.equal((await readWorkspaceHead(api)).revisionID, job.candidateRevisionID)
  assert.equal(decoder.decode((await readWorkspaceRevision(api, job.candidateRevisionID)).files[0]?.data), "committed\n")
  await assert.rejects(abortNativeWorkspaceWriter(api, { ...job, fence: reserved.owner.fence,
    verifiedStopEvidence: evidence, outcome: "failed" }), /ownership is stale/)
  assert.equal((await readWorkspaceHead(api)).revisionID, job.candidateRevisionID, "late failure cannot replace a committed revision")
})
