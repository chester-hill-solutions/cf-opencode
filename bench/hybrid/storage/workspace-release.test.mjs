import assert from "node:assert/strict"
import test from "node:test"
import { HEAD, decoder, memoryApi } from "./workspace-test-helpers.mjs"
import {
  abortNativeWorkspaceWriter,
  applyWorkspaceEdits,
  cancelUnissuedNativeWorkspaceWriter,
  createWorkspace,
  drainWorkspaceWriters,
  publishWorkspaceEditsWithWriter,
  readWorkspaceHead,
  readWorkspaceRevision,
  readWorkspaceWriters,
  reserveNativeWorkspaceWriter,
} from "./workspace.mjs"

// A fresh adapter over the same durable object bytes models a recreated
// service/DO: nothing in memory survives, every read comes from storage.
function reopenApi(api) {
  const reopened = memoryApi()
  for (const [key, value] of api.objects) {
    reopened.objects.set(key, { ...value, data: new Uint8Array(value.data) })
  }
  return reopened
}

async function headSnapshot(api) {
  const object = await api.get(HEAD)
  return { etag: object.etag, data: decoder.decode(object.data) }
}

function nativeRequest(expectedRevision, intentSHA256 = "1".repeat(64)) {
  return {
    jobID: crypto.randomUUID(),
    expectedRevision,
    candidateRevisionID: crypto.randomUUID(),
    intentSHA256,
  }
}

function stopEvidence(owner, identitySHA256 = "2".repeat(64)) {
  return {
    verified: true,
    jobID: owner.jobID,
    expectedRevision: owner.expectedRevision,
    candidateRevisionID: owner.candidateRevisionID,
    fence: owner.fence,
    vmStarted: true,
    qemuStopped: true,
    cleanupConfirmed: true,
    identitySHA256,
  }
}

async function nativeOwner(api, files = [{ path: "README.md", data: "base\n" }]) {
  const base = await createWorkspace(api, files)
  const request = nativeRequest(base.revisionID)
  const reservation = await reserveNativeWorkspaceWriter(api, request)
  assert.equal(reservation.status, "owner")
  return { base, request, owner: reservation.owner }
}

test("only the owning writer and fence release a native slot; forged releases change nothing", async () => {
  const api = memoryApi()
  const { base, request, owner } = await nativeOwner(api)
  const fence = owner.fence
  const queued = await applyWorkspaceEdits(api, base.revisionID, [{ path: "queued.txt", data: "queued\n" }])
  assert.equal(queued.status, "queued")
  const before = await headSnapshot(api)

  // A forged fence carrying matching forged evidence must not release the slot.
  await assert.rejects(publishWorkspaceEditsWithWriter(api, {
    ...request, fence: fence + 1, edits: [{ path: "README.md", data: "forged\n" }],
    verifiedStopEvidence: stopEvidence({ ...request, fence: fence + 1 }),
  }), /ownership is stale|verified matching executor stop evidence/)
  // A foreign job cannot release another writer's slot, even with the real fence.
  const foreign = nativeRequest(base.revisionID, "3".repeat(64))
  await assert.rejects(publishWorkspaceEditsWithWriter(api, {
    ...foreign, fence, edits: [{ path: "README.md", data: "foreign\n" }],
    verifiedStopEvidence: stopEvidence({ ...foreign, fence }),
  }), /ownership is stale/)
  // Failure settlement and cancellation are fenced the same way.
  await assert.rejects(abortNativeWorkspaceWriter(api, {
    ...request, fence: fence + 1, outcome: "failed",
    verifiedStopEvidence: stopEvidence({ ...request, fence: fence + 1 }),
  }), /ownership is stale|verified matching executor stop evidence/)
  await assert.rejects(cancelUnissuedNativeWorkspaceWriter(api, {
    ...request, candidateRevisionID: crypto.randomUUID(),
  }), /issued or changed native writer cannot be cancelled/)

  assert.deepEqual(await headSnapshot(api), before, "a refused release never changes the head")
  const retained = await readWorkspaceWriters(api)
  assert.equal(retained.owner.jobID, request.jobID)
  assert.equal(retained.owner.fence, fence)
  assert.deepEqual(retained.queue.map(row => row.jobID), [queued.candidateRevision])

  // The verified release is the only one that settles the slot.
  const committed = await publishWorkspaceEditsWithWriter(api, {
    ...request, fence, edits: [{ path: "README.md", data: "native\n" }],
    verifiedStopEvidence: stopEvidence(owner),
  })
  assert.equal(committed.status, "committed")
  const settled = await readWorkspaceWriters(api)
  assert.equal(settled.owner, null)
  assert.equal(settled.completed.filter(row => row.request.jobID === request.jobID).length, 1)
  const queuedReceipt = settled.completed.find(row => row.request.jobID === queued.candidateRevision)
  assert.equal(queuedReceipt.result.status, "conflict", "the queued editor is settled only after the release")
  const afterRelease = await headSnapshot(api)
  const writes = api.writeCount()
  assert.deepEqual(await publishWorkspaceEditsWithWriter(api, {
    ...request, fence, edits: [{ path: "README.md", data: "native\n" }],
    verifiedStopEvidence: stopEvidence(owner),
  }), committed)
  assert.equal(api.writeCount(), writes, "a later replay of the same release writes nothing")
  assert.deepEqual(await headSnapshot(api), afterRelease)
  assert.equal((await readWorkspaceWriters(api)).completed.filter(row => row.request.jobID === queued.candidateRevision).length, 1)
})

test("releasing the same native writer twice settles one receipt and never advances the head", async () => {
  const api = memoryApi()
  const { request, owner } = await nativeOwner(api)
  const edits = [{ path: "README.md", data: "once\n", executable: true }]
  const evidence = stopEvidence(owner)
  const first = await publishWorkspaceEditsWithWriter(api, { ...request, fence: owner.fence, edits, verifiedStopEvidence: evidence })
  assert.equal(first.status, "committed")
  const snapshot = await headSnapshot(api)
  const writes = api.writeCount()
  const second = await publishWorkspaceEditsWithWriter(api, { ...request, fence: owner.fence, edits, verifiedStopEvidence: evidence })
  assert.deepEqual(second, first)
  assert.equal(api.writeCount(), writes, "release replay is read-only")
  assert.deepEqual(await headSnapshot(api), snapshot, "release replay does not publish a second head")
  assert.equal((await readWorkspaceWriters(api)).completed.filter(row => row.request.jobID === request.jobID).length, 1,
    "release replay does not settle the writer twice")
})

test("a failed writer release replays read-only", async () => {
  const api = memoryApi()
  const { request, owner } = await nativeOwner(api)
  const settlement = {
    ...request, fence: owner.fence, outcome: "failed",
    verifiedStopEvidence: stopEvidence(owner, "4".repeat(64)),
  }
  const first = await abortNativeWorkspaceWriter(api, settlement)
  assert.equal(first.status, "failed")
  const snapshot = await headSnapshot(api)
  const writes = api.writeCount()
  assert.deepEqual(await abortNativeWorkspaceWriter(api, settlement), first)
  assert.equal(api.writeCount(), writes)
  assert.deepEqual(await headSnapshot(api), snapshot)
  assert.equal((await readWorkspaceWriters(api)).completed.filter(row => row.request.jobID === request.jobID).length, 1)
})

test("a delayed release recovers a committed revision without overwriting a later head", async () => {
  const api = memoryApi()
  const { request, owner } = await nativeOwner(api)
  const edits = [{ path: "README.md", data: "first\n" }]
  const evidence = stopEvidence(owner)
  const committed = await publishWorkspaceEditsWithWriter(api, { ...request, fence: owner.fence, edits, verifiedStopEvidence: evidence })
  assert.equal(committed.status, "committed")

  // Advance past the bounded receipt ring so the delayed release cannot rely
  // on its in-memory completion record.
  let head = committed.revisionID
  for (let index = 0; index < 70; index++) {
    const next = await applyWorkspaceEdits(api, head, [{ path: "later.txt", data: String(index) }])
    assert.equal(next.status, "committed")
    head = next.revisionID
  }
  const nextRequest = nativeRequest(head)
  const nextOwner = await reserveNativeWorkspaceWriter(api, nextRequest)
  assert.equal(nextOwner.status, "owner")
  const snapshot = await headSnapshot(api)
  const writes = api.writeCount()

  // Changed evidence must not be trusted just because the original receipt
  // has rolled out of the ring.
  await assert.rejects(publishWorkspaceEditsWithWriter(api, {
    ...request, fence: owner.fence, edits, verifiedStopEvidence: { ...evidence, identitySHA256: "5".repeat(64) },
  }), /stop evidence changed/)
  const replay = await publishWorkspaceEditsWithWriter(api, { ...request, fence: owner.fence, edits, verifiedStopEvidence: evidence })
  assert.deepEqual(replay, committed, "the committed revision is proven from ancestry, not replayed blind")
  assert.equal(api.writeCount(), writes)
  assert.deepEqual(await headSnapshot(api), snapshot, "the delayed release leaves the newer head in place")
  const writers = await readWorkspaceWriters(api)
  assert.equal(writers.owner.jobID, nextRequest.jobID, "the delayed release does not clear a later writer")
  assert.equal(writers.owner.fence, nextOwner.owner.fence)
})

test("release recovers committed revision and fence state after adapter recreation", async () => {
  for (const crashPoint of ["before-release", "after-release"]) {
    const api = memoryApi()
    const { base, request, owner } = await nativeOwner(api)
    const fence = owner.fence
    const edits = [{ path: "README.md", data: `native ${crashPoint}\n`, executable: true }]
    const evidence = stopEvidence(owner)
    const rawPut = api.put.bind(api)
    const rawGet = api.get.bind(api)
    let interrupted = false
    api.put = async (key, data, options = {}) => {
      if (key === HEAD && !interrupted) {
        const record = JSON.parse(decoder.decode(data))
        if (record.revisionID === request.candidateRevisionID && record.writers.owner === null &&
          record.writers.completed.some(row => row.request.jobID === request.jobID)) {
          interrupted = true
          if (crashPoint === "after-release") await rawPut(key, data, options)
          throw new Error(`simulated host loss ${crashPoint}`)
        }
      }
      return rawPut(key, data, options)
    }
    api.get = async key => {
      if (interrupted && key === HEAD) {
        interrupted = false
        throw new Error("simulated host loss during release read")
      }
      return rawGet(key)
    }
    await assert.rejects(publishWorkspaceEditsWithWriter(api, {
      ...request, fence, edits, verifiedStopEvidence: evidence,
    }), /simulated host loss/)
    api.put = rawPut
    api.get = rawGet

    const reopened = reopenApi(api)
    assert.equal((await readWorkspaceHead(reopened)).revisionID, request.candidateRevisionID)
    const recovered = await readWorkspaceWriters(reopened)
    if (crashPoint === "before-release") {
      assert.equal(recovered.owner.jobID, request.jobID)
      assert.equal(recovered.owner.fence, fence, "the persisted fence is recovered")
      assert.notEqual(recovered.owner.stopEvidenceSHA256, null)
      assert.notEqual(recovered.owner.outputFilesSHA256, null)
    } else {
      assert.equal(recovered.owner, null)
      assert.equal(recovered.completed.filter(row => row.request.jobID === request.jobID).length, 1)
    }
    const revision = await readWorkspaceRevision(reopened, request.candidateRevisionID)
    assert.equal(decoder.decode(revision.files[0].data), `native ${crashPoint}\n`)
    assert.equal(revision.files[0].mode, 0o755)

    await assert.rejects(publishWorkspaceEditsWithWriter(reopened, {
      ...request, fence, edits, verifiedStopEvidence: { ...evidence, identitySHA256: "6".repeat(64) },
    }), /stop evidence changed/)
    const replay = await publishWorkspaceEditsWithWriter(reopened, { ...request, fence, edits, verifiedStopEvidence: evidence })
    assert.deepEqual(replay, { status: "committed", revisionID: request.candidateRevisionID, parentRevision: base.revisionID })
    const settled = await readWorkspaceWriters(reopened)
    assert.equal(settled.owner, null)
    assert.equal(settled.completed.filter(row => row.request.jobID === request.jobID).length, 1,
      "recovery completes the original settlement instead of recording a second one")
  }
})

test("a queued editor is admitted only after a verified release", async () => {
  const api = memoryApi()
  const { base, request, owner } = await nativeOwner(api)
  const queued = await applyWorkspaceEdits(api, base.revisionID, [{ path: "queued.txt", data: "queued\n" }])
  assert.equal(queued.status, "queued")
  const before = await headSnapshot(api)

  await assert.rejects(publishWorkspaceEditsWithWriter(api, {
    ...request, fence: owner.fence + 1, edits: [{ path: "README.md", data: "forged\n" }],
    verifiedStopEvidence: stopEvidence({ ...request, fence: owner.fence + 1 }),
  }), /ownership is stale|verified matching executor stop evidence/)
  await assert.rejects(abortNativeWorkspaceWriter(api, {
    ...request, fence: owner.fence, outcome: "failed",
    verifiedStopEvidence: { ...stopEvidence(owner), qemuStopped: false },
  }), /verified matching executor stop evidence/)
  assert.equal((await drainWorkspaceWriters(api)).status, "blocked", "an unverified native owner holds the queue")
  const held = await readWorkspaceWriters(api)
  assert.equal(held.owner.jobID, request.jobID)
  assert.deepEqual(held.queue.map(row => row.jobID), [queued.candidateRevision])
  assert.deepEqual(await headSnapshot(api), before)

  const committed = await publishWorkspaceEditsWithWriter(api, {
    ...request, fence: owner.fence, edits: [{ path: "README.md", data: "native\n" }],
    verifiedStopEvidence: stopEvidence(owner),
  })
  assert.equal(committed.status, "committed")
  const admitted = await readWorkspaceWriters(api)
  assert.equal(admitted.owner, null)
  assert.deepEqual(admitted.queue, [])
  assert.equal(admitted.completed.find(row => row.request.jobID === queued.candidateRevision).result.status, "conflict")
  assert.equal((await readWorkspaceHead(api)).revisionID, committed.revisionID)
})

test("release refuses evidence that no longer matches the recorded stop and output digests", async () => {
  const api = memoryApi()
  const { request, owner } = await nativeOwner(api)
  const edits = [{ path: "README.md", data: "recorded\n", executable: true }]
  const evidence = stopEvidence(owner)
  const rawPut = api.put.bind(api)
  let interruptStage = true
  api.put = async (key, data, options = {}) => {
    if (interruptStage && key === `workspace/revisions/${request.candidateRevisionID}`) {
      interruptStage = false
      throw new Error("host stopped after persisting stop proof")
    }
    return rawPut(key, data, options)
  }
  await assert.rejects(publishWorkspaceEditsWithWriter(api, {
    ...request, fence: owner.fence, edits, verifiedStopEvidence: evidence,
  }), /host stopped/)
  api.put = rawPut
  const held = (await readWorkspaceWriters(api)).owner
  assert.equal(held.fence, owner.fence)
  assert.notEqual(held.stopEvidenceSHA256, null)
  assert.notEqual(held.outputFilesSHA256, null)
  const before = await headSnapshot(api)
  const writes = api.writeCount()

  await assert.rejects(publishWorkspaceEditsWithWriter(api, {
    ...request, fence: owner.fence, edits,
    verifiedStopEvidence: { ...evidence, identitySHA256: "7".repeat(64) },
  }), /output or stop evidence changed/)
  await assert.rejects(publishWorkspaceEditsWithWriter(api, {
    ...request, fence: owner.fence, edits: [{ path: "README.md", data: "different output\n" }],
    verifiedStopEvidence: evidence,
  }), /output or stop evidence changed/)
  assert.equal(api.writeCount(), writes)
  assert.deepEqual(await headSnapshot(api), before)
  const stillHeld = (await readWorkspaceWriters(api)).owner
  assert.equal(stillHeld.stopEvidenceSHA256, held.stopEvidenceSHA256)
  assert.equal(stillHeld.outputFilesSHA256, held.outputFilesSHA256)

  const committed = await publishWorkspaceEditsWithWriter(api, {
    ...request, fence: owner.fence, edits, verifiedStopEvidence: evidence,
  })
  assert.equal(committed.status, "committed")
})
