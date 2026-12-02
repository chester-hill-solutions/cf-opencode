import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import test from "node:test"
import { HEAD, encoder, memoryApi } from "./workspace-test-helpers.mjs"
import { workspacePhase } from "./workspace-api.mjs"
import { exportWorkspaceObjects } from "./backup.mjs"
import {
  applyWorkspaceEdits, cancelUnissuedNativeWorkspaceWriter,
  createWorkspace, publishWorkspaceEditsWithWriter, readWorkspaceHead, readWorkspaceWriters,
  reserveNativeWorkspaceWriter,
} from "./workspace.mjs"

function forkApi(api) {
  const fork = memoryApi()
  for (const [key, value] of api.objects) fork.objects.set(key, { ...value, data: new Uint8Array(value.data) })
  return fork
}

function contentHashApi() {
  const api = memoryApi()
  const put = api.put.bind(api)
  api.put = async (key, data, options) => {
    const response = await put(key, data, options)
    const etag = createHash("sha256").update(data).digest("hex")
    api.objects.get(key).etag = etag
    return { ...response, etag }
  }
  return api
}

test("unissued native writer cancellation leaves an exact durable tombstone and replays read-only", async () => {
  const api = memoryApi()
  const base = await createWorkspace(api, [{ path: "base.txt", data: "base" }])
  const request = {
    jobID: crypto.randomUUID(), expectedRevision: base.revisionID,
    candidateRevisionID: crypto.randomUUID(), intentSHA256: "c".repeat(64),
  }
  const headBefore = await api.get(HEAD)
  const put = api.put.bind(api)
  let loseBarrierAck = true
  api.put = async (key, data, options) => {
    const result = await put(key, data, options)
    if (key === HEAD && loseBarrierAck) {
      loseBarrierAck = false
      throw new Error("cancellation barrier acknowledgement lost")
    }
    return result
  }
  const cancelled = await workspacePhase(api, "workspace-cancel-unissued-native-writer", request)
  assert.deepEqual(cancelled, { status: "cancelled" })
  assert.notEqual((await api.get(HEAD)).etag, headBefore.etag, "even absent-slot cancellation changes the head ETag")
  const writes = api.writeCount()
  assert.deepEqual(await cancelUnissuedNativeWorkspaceWriter(api, request), cancelled)
  assert.deepEqual(await reserveNativeWorkspaceWriter(api, request), { status: "cancelled", settled: true })
  assert.equal(api.writeCount(), writes, "durable cancellation replay and later reserve do not write")
  assert.equal(api.objects.has(`workspace/native-cancel-decisions/${request.jobID}`), true)
  assert.equal(api.objects.has(`workspace/native-cancel-intents/${request.jobID}`), true)
  const snapshot = await exportWorkspaceObjects(api, base.revisionID)
  assert.equal(snapshot.objects.some(object => object.key.includes("native-cancel")), false,
    "named-revision backup covers immutable workspace content, not host writer-control receipts")
  await assert.rejects(cancelUnissuedNativeWorkspaceWriter(api, { ...request, intentSHA256: "d".repeat(64) }), /identity changed|conflicts with prior decision/)

  // A new adapter instance sees the immutable cancellation objects and cannot
  // execute this ID even after unrelated completed receipts have rolled over.
  for (let index = 0; index < 70; index++) {
    const current = await readWorkspaceHead(api)
    await applyWorkspaceEdits(api, current.revisionID, [{ path: "tick.txt", data: String(index) }])
  }
  const restarted = forkApi(api)
  const afterRollover = restarted.writeCount()
  assert.deepEqual(await reserveNativeWorkspaceWriter(restarted, request), { status: "cancelled", settled: true })
  assert.equal(restarted.writeCount(), afterRollover)
})

test("cancellation CAS fences delayed reservation and preserves foreign ownership", async () => {
  const api = contentHashApi()
  const base = await createWorkspace(api, [{ path: "base.txt", data: "base" }])
  const first = {
    jobID: crypto.randomUUID(), expectedRevision: base.revisionID,
    candidateRevisionID: crypto.randomUUID(), intentSHA256: "e".repeat(64),
  }
  const delayed = {
    jobID: crypto.randomUUID(), expectedRevision: base.revisionID,
    candidateRevisionID: crypto.randomUUID(), intentSHA256: "f".repeat(64),
  }
  const firstOwner = await reserveNativeWorkspaceWriter(api, first)
  assert.equal(firstOwner.status, "owner")

  let blocked = false, entered, release
  const paused = new Promise(resolve => { entered = resolve })
  const gate = new Promise(resolve => { release = resolve })
  const rawGet = api.get.bind(api)
  const intentKey = `workspace/native-cancel-intents/${delayed.jobID}`
  api.get = async key => {
    try {
      const result = await rawGet(key)
      return result
    } catch (error) {
      if (key === intentKey && !blocked) {
        blocked = true
        entered()
        await gate
      }
      throw error
    }
  }
  const lateReservation = reserveNativeWorkspaceWriter(api, delayed)
  await paused
  const priorHead = await api.get(HEAD)
  assert.deepEqual(await cancelUnissuedNativeWorkspaceWriter(api, delayed), { status: "cancelled" })
  assert.notEqual((await api.get(HEAD)).etag, priorHead.etag, "the barrier changes head bytes when ETags hash content")
  release()
  assert.deepEqual(await lateReservation, { status: "cancelled", settled: true })
  const stillOwned = await readWorkspaceWriters(api)
  assert.equal(stillOwned.owner.jobID, first.jobID)
  assert.equal(stillOwned.owner.fence, firstOwner.owner.fence)

  assert.deepEqual(await cancelUnissuedNativeWorkspaceWriter(api, first), { status: "cancelled" })
  assert.equal((await readWorkspaceWriters(api)).owner, null)
})

test("first cancellation recovery finishes a promoted queued edit after death before the decision record", async () => {
  const api = memoryApi()
  const base = await createWorkspace(api, [{ path: "README.md", data: "base" }])
  const request = {
    jobID: crypto.randomUUID(), expectedRevision: base.revisionID,
    candidateRevisionID: crypto.randomUUID(), intentSHA256: "7".repeat(64),
  }
  assert.equal((await reserveNativeWorkspaceWriter(api, request)).status, "owner")
  const queued = await applyWorkspaceEdits(api, base.revisionID, [{ path: "after.txt", data: "must drain" }])
  assert.equal(queued.status, "queued")
  const decisionKey = `workspace/native-cancel-decisions/${request.jobID}`
  const rawPut = api.put.bind(api)
  let crashBeforeDecision = true
  api.put = async (key, data, options) => {
    if (key === decisionKey && crashBeforeDecision) {
      crashBeforeDecision = false
      throw new Error("host died after promotion and before cancellation decision")
    }
    return rawPut(key, data, options)
  }
  await assert.rejects(cancelUnissuedNativeWorkspaceWriter(api, request), /host died/)
  const interrupted = await readWorkspaceWriters(api)
  assert.equal(interrupted.owner.candidateRevisionID, queued.candidateRevision, "the CAS already promoted the queued edit")
  assert.equal(api.objects.has(`workspace/native-cancel-intents/${request.jobID}`), true)
  assert.equal(api.objects.has(decisionKey), false)
  api.put = rawPut

  assert.deepEqual(await cancelUnissuedNativeWorkspaceWriter(api, request), { status: "cancelled" })
  assert.equal((await readWorkspaceHead(api)).revisionID, queued.candidateRevision,
    "the first recovery writes the decision and drains the promoted edit")
  assert.equal((await readWorkspaceWriters(api)).owner, null)
})

test("settled cancellation never reissues a stop-pending writer and recovers its commit witness after ring eviction", async () => {
  const api = memoryApi()
  const base = await createWorkspace(api, [{ path: "README.md", data: "base" }])
  const request = {
    jobID: crypto.randomUUID(), expectedRevision: base.revisionID,
    candidateRevisionID: crypto.randomUUID(), intentSHA256: "8".repeat(64),
  }
  const reservation = await reserveNativeWorkspaceWriter(api, request)
  const evidence = {
    verified: true, jobID: request.jobID, expectedRevision: base.revisionID,
    candidateRevisionID: request.candidateRevisionID, fence: reservation.owner.fence,
    vmStarted: true, qemuStopped: true, cleanupConfirmed: true, identitySHA256: "9".repeat(64),
  }
  const intent = {
    schemaVersion: 1,
    request: { ...request, kind: "native" },
  }
  await api.put(`workspace/native-cancel-intents/${request.jobID}`, encoder.encode(JSON.stringify(intent)), {
    ifNoneMatch: "*", contentType: "application/json",
  })

  const edits = [{ path: "README.md", data: "published", executable: true }]
  const rawPut = api.put.bind(api)
  let interruptStage = true
  api.put = async (key, data, options) => {
    if (interruptStage && key === `workspace/revisions/${request.candidateRevisionID}`) {
      interruptStage = false
      throw new Error("host stopped after persisting executor stop proof")
    }
    return rawPut(key, data, options)
  }
  await assert.rejects(publishWorkspaceEditsWithWriter(api, {
    ...request, fence: reservation.owner.fence, edits, verifiedStopEvidence: evidence,
  }), /host stopped/)
  const proofHeld = await readWorkspaceWriters(api)
  assert.equal(proofHeld.owner.fence, reservation.owner.fence)
  assert.equal(proofHeld.owner.stopEvidenceSHA256 !== null, true)

  await assert.rejects(cancelUnissuedNativeWorkspaceWriter(api, request), /issued or changed native writer cannot be cancelled/)
  const beforeRetry = api.writeCount()
  assert.deepEqual(await reserveNativeWorkspaceWriter(api, request), { status: "settled" })
  assert.equal(api.writeCount(), beforeRetry, "generic settled decision does not allocate another owner or fabricate a result")
  assert.equal((await readWorkspaceWriters(api)).owner.fence, reservation.owner.fence)

  api.put = rawPut
  const committed = await publishWorkspaceEditsWithWriter(api, {
    ...request, fence: reservation.owner.fence, edits, verifiedStopEvidence: evidence,
  })
  assert.equal(committed.status, "committed")
  let parent = committed.revisionID
  for (let index = 0; index < 70; index++) {
    const next = await applyWorkspaceEdits(api, parent, [{ path: "rollover.txt", data: String(index) }])
    assert.equal(next.status, "committed")
    parent = next.revisionID
  }
  const writes = api.writeCount()
  assert.deepEqual(await reserveNativeWorkspaceWriter(api, request), {
    status: "committed", settled: true,
    result: { status: "committed", revisionID: request.candidateRevisionID, parentRevision: base.revisionID },
  })
  assert.equal(api.writeCount(), writes, "immutable commit witness is reconciled read-only after receipt eviction")
})

test("cancelling an unissued owner promotes and drains queued edits, but settled output cannot be cancelled", async () => {
  const api = memoryApi()
  const base = await createWorkspace(api, [{ path: "README.md", data: "base" }])
  const request = {
    jobID: crypto.randomUUID(), expectedRevision: base.revisionID,
    candidateRevisionID: crypto.randomUUID(), intentSHA256: "a".repeat(64),
  }
  const owner = await reserveNativeWorkspaceWriter(api, request)
  assert.equal(owner.status, "owner")
  const queued = await applyWorkspaceEdits(api, base.revisionID, [{ path: "after.txt", data: "queued" }])
  assert.equal(queued.status, "queued")
  const rawGet = api.get.bind(api)
  let interruptDrain = true
  api.get = async key => {
    if (interruptDrain && key === `workspace/revisions/${queued.candidateRevision}` &&
      api.objects.has(`workspace/native-cancel-decisions/${request.jobID}`)) {
      interruptDrain = false
      throw new Error("coordinator stopped after cancellation commit, before queued drain")
    }
    return rawGet(key)
  }
  assert.deepEqual(await cancelUnissuedNativeWorkspaceWriter(api, request), { status: "cancelled" })
  assert.equal((await readWorkspaceHead(api)).revisionID, base.revisionID, "the interrupted drain did not publish")
  api.get = rawGet
  assert.deepEqual(await cancelUnissuedNativeWorkspaceWriter(api, request), { status: "cancelled" })
  assert.equal((await readWorkspaceHead(api)).revisionID, queued.candidateRevision, "cancellation replay drains durable queued work")
  assert.equal((await readWorkspaceWriters(api)).owner, null)

  const committedApi = memoryApi()
  const committedBase = await createWorkspace(committedApi, [{ path: "README.md", data: "again" }])
  const committedRequest = {
    jobID: crypto.randomUUID(), expectedRevision: committedBase.revisionID,
    candidateRevisionID: crypto.randomUUID(), intentSHA256: "b".repeat(64),
  }
  const committedOwner = await reserveNativeWorkspaceWriter(committedApi, committedRequest)
  const verifiedStopEvidence = {
    verified: true, jobID: committedRequest.jobID, expectedRevision: committedBase.revisionID,
    candidateRevisionID: committedRequest.candidateRevisionID, fence: committedOwner.owner.fence,
    vmStarted: true, qemuStopped: true, cleanupConfirmed: true, identitySHA256: "9".repeat(64),
  }
  const publication = await publishWorkspaceEditsWithWriter(committedApi, {
    ...committedRequest, fence: committedOwner.owner.fence,
    edits: [{ path: "README.md", data: "published" }], verifiedStopEvidence,
  })
  assert.equal(publication.status, "committed")
  const writes = committedApi.writeCount()
  await assert.rejects(cancelUnissuedNativeWorkspaceWriter(committedApi, committedRequest), /settled native writer cannot be cancelled/)
  assert.equal(committedApi.writeCount(), writes, "settled output is untouched by cancellation")
})

