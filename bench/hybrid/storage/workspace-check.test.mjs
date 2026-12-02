import assert from "node:assert/strict"
import test from "node:test"
import { randomUUID } from "node:crypto"
import { applyWorkspaceEdits, createWorkspace, publishWorkspaceCheck, readWorkspaceRevision } from "./workspace.mjs"
import { decoder, encoder, HEAD, memoryApi, storedHead } from "./workspace-test-helpers.mjs"

test("publishes an immutable check child with exact input bytes and read-only replay after later advances", async () => {
  const api = memoryApi()
  const input = await createWorkspace(api, [
    { path: "README.md", data: "reviewed input\n" },
    { path: "payload.bin", data: new Uint8Array([0, 255, 10]), executable: true },
  ])
  const request = { requestID: randomUUID(), inputRevision: input.revisionID, completionSHA256: "a".repeat(64) }
  const published = await publishWorkspaceCheck(api, request)
  assert.deepEqual(published, { status: "committed", revisionID: request.requestID, parentRevision: input.revisionID })
  const result = await readWorkspaceRevision(api, published.revisionID)
  const original = await readWorkspaceRevision(api, input.revisionID)
  assert.equal(result.parentRevision, input.revisionID)
  assert.equal(result.checkSHA256, request.completionSHA256)
  assert.deepEqual(result.files.map(file => ({ path: file.path, mode: file.mode, data: [...file.data] })),
    original.files.map(file => ({ path: file.path, mode: file.mode, data: [...file.data] })))

  let writes = api.writeCount()
  assert.deepEqual(await publishWorkspaceCheck(api, request), published)
  assert.equal(api.writeCount(), writes, "exact replay after proof must not write")
  const later = await applyWorkspaceEdits(api, request.requestID, [{ path: "later.txt", data: "next" }])
  assert.equal(later.status, "committed")
  writes = api.writeCount()
  assert.deepEqual(await publishWorkspaceCheck(api, request), published)
  assert.equal(api.writeCount(), writes, "ancestry-proven replay after a later update must not write")
})

test("racing check publications retain both proof candidates and report a conflict read-only", async () => {
  const api = memoryApi()
  const input = await createWorkspace(api, [{ path: "shared.bin", data: new Uint8Array([0, 255, 42]) }])
  const rawGet = api.get.bind(api)
  let reads = 0
  let release
  let waiting = new Promise(resolve => { release = resolve })
  api.get = async key => {
    const result = await rawGet(key)
    if (key === HEAD && reads < 2) {
      reads++
      if (reads === 2) release()
      await waiting
    }
    return result
  }
  const requests = [0, 1].map(index => ({ requestID: randomUUID(), inputRevision: input.revisionID, completionSHA256: String(index + 1).repeat(64) }))
  const results = await Promise.all(requests.map(request => publishWorkspaceCheck(api, request)))
  assert.deepEqual(results.map(result => result.status).sort(), ["committed", "conflict"])
  const winner = results.find(result => result.status === "committed")
  const loser = results.find(result => result.status === "conflict")
  assert.equal(await storedHead(api), winner.revisionID)
  const retained = await readWorkspaceRevision(api, loser.candidateRevision)
  assert.equal(retained.parentRevision, input.revisionID)
  assert.equal(retained.checkSHA256, requests.find(request => request.requestID === loser.candidateRevision).completionSHA256)
  let writes = api.writeCount()
  assert.deepEqual(await publishWorkspaceCheck(api, requests.find(request => request.requestID === loser.candidateRevision)), loser)
  assert.equal(api.writeCount(), writes, "a losing result replays as conflict without writing")
})

test("lost candidate and head acknowledgements recover by the same request ID without redoing work", async () => {
  const api = memoryApi()
  const input = await createWorkspace(api, [{ path: "source.txt", data: "unchanged" }])
  const request = { requestID: randomUUID(), inputRevision: input.revisionID, completionSHA256: "b".repeat(64) }
  const rawPut = api.put.bind(api)
  let loseCandidateAck = true, loseHeadAck = true
  api.put = async (key, data, options = {}) => {
    const result = await rawPut(key, data, options)
    if (key === `workspace/revisions/${request.requestID}` && loseCandidateAck) {
      loseCandidateAck = false
      throw new Error("candidate acknowledgement lost")
    }
    if (key === HEAD && options.ifMatch && loseHeadAck && JSON.parse(decoder.decode(data)).revisionID === request.requestID) {
      loseHeadAck = false
      throw new Error("head acknowledgement lost")
    }
    return result
  }
  assert.deepEqual(await publishWorkspaceCheck(api, request), { status: "committed", revisionID: request.requestID, parentRevision: input.revisionID })
  const writes = api.writeCount()
  assert.deepEqual(await publishWorkspaceCheck(api, request), { status: "committed", revisionID: request.requestID, parentRevision: input.revisionID })
  assert.equal(api.writeCount(), writes)
  assert.equal((await readWorkspaceRevision(api, request.requestID)).checkSHA256, request.completionSHA256)
})

test("rejects wrong check proof or candidate content without overwriting it", async () => {
  const api = memoryApi()
  const input = await createWorkspace(api, [{ path: "input.txt", data: "input" }])
  const inputManifest = JSON.parse(decoder.decode(api.objects.get(`workspace/revisions/${input.revisionID}`).data))
  const request = { requestID: randomUUID(), inputRevision: input.revisionID, completionSHA256: "c".repeat(64) }
  await api.put(`workspace/revisions/${request.requestID}`, encoder.encode(JSON.stringify({ ...inputManifest,
    revisionID: request.requestID, parentRevision: input.revisionID, createdAt: 1, checkSHA256: "d".repeat(64) })), { ifNoneMatch: "*" })
  let writes = api.writeCount()
  await assert.rejects(publishWorkspaceCheck(api, request), /conflicts with its publication proof/)
  assert.equal(api.writeCount(), writes)

  const other = await applyWorkspaceEdits(api, input.revisionID, [{ path: "other.txt", data: "other" }])
  const otherManifest = JSON.parse(decoder.decode(api.objects.get(`workspace/revisions/${other.revisionID}`).data))
  const wrongContent = { requestID: randomUUID(), inputRevision: input.revisionID, completionSHA256: "e".repeat(64) }
  await api.put(`workspace/revisions/${wrongContent.requestID}`, encoder.encode(JSON.stringify({ ...otherManifest,
    revisionID: wrongContent.requestID, parentRevision: input.revisionID, createdAt: 1, checkSHA256: wrongContent.completionSHA256 })), { ifNoneMatch: "*" })
  writes = api.writeCount()
  await assert.rejects(publishWorkspaceCheck(api, wrongContent), /conflicts with its publication proof or input/)
  assert.equal(api.writeCount(), writes)
})
